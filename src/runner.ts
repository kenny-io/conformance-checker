import { PaystackClient } from "./paystack.ts";
import { chargeSuccessEvent, deliver, encodings, type Delivery } from "./probe.ts";
import { latencyCheck, replayCheck, serverSideVerifyCheck, signatureChecks, type ProbeContext } from "./checks.ts";
import { DEMO_SECRET } from "./targets/shared.ts";
import type { CheckResult, RunReport } from "./types.ts";

export interface RunOptions {
  secretKey?: string;
  webhookUrl?: string;
  stateUrl?: string;
  amountKobo?: number;
  email?: string;
  allowPrivateTargets?: boolean;
  demoTarget?: boolean;
  paystackClientFactory?: (secretKey: string) => PaystackClient;
}

export async function run(opts: RunOptions): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const amountKobo = opts.amountKobo ?? 5000;
  const email = opts.email ?? "conformance+checker@example.com";
  const checks: CheckResult[] = [];

  const report: RunReport = {
    startedAt,
    webhookUrl: opts.webhookUrl ?? null,
    lifecycle: { ran: false, calls: [] },
    checks,
    summary: { pass: 0, fail: 0, warn: 0, unknown: 0 },
  };

  let reference = `conformance_run_${Date.now()}`;
  let client: PaystackClient | null = null;

  // The sample secret signs local probes only.
  if (opts.secretKey && opts.secretKey !== DEMO_SECRET) {
    client = opts.paystackClientFactory?.(opts.secretKey) ?? new PaystackClient(opts.secretKey);
    report.lifecycle.ran = true;
    reference = `pcc_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    report.lifecycle.reference = reference;

    const banks = await client.listBanks();
    if (!banks.ok) {
      const evidence = `GET /bank → ${banks.status ? `HTTP ${banks.status}` : "transport failure"}`;
      checks.push(
        apiObservationUnavailable(
          "abandoned-terminal",
          "Transaction status could not be observed",
          "The API connectivity check failed, so no transaction lifecycle claim was made.",
          evidence,
        ),
        apiObservationUnavailable(
          "kobo-naira",
          "Amount units could not be compared",
          "The API connectivity check failed, so no amount comparison was made.",
          evidence,
        ),
        apiObservationUnavailable(
          "refund-ambiguity",
          "Refund response could not be observed",
          "The API connectivity check failed, so no refund outcome claim was made.",
          evidence,
        ),
      );
    } else {
      const init = await client.initializeTransaction({ email, amountKobo, reference });
      const verified = await client.verifyTransaction(reference);
      checks.push(
        verified.ok && typeof verified.body?.data?.status === "string"
          ? unpaidStatusAdvisory(verified.body.data.status, reference)
          : apiObservationUnavailable(
            "abandoned-terminal",
            "Transaction status could not be observed",
            "The verify call must succeed before its status can support a lifecycle observation.",
            `GET /transaction/verify/:reference → HTTP ${verified.status}`,
          ),
      );
      checks.push(
        init.ok && verified.ok && typeof verified.body?.data?.amount === "number"
          ? koboAdvisory(amountKobo, init.body?.data, verified.body.data.amount)
          : apiObservationUnavailable(
            "kobo-naira",
            "Amount units could not be compared",
            "Successful initialise and verify responses are required to compare amount values.",
            `initialize HTTP ${init.status}; verify HTTP ${verified.status}`,
          ),
      );

      const customer = await client.createCustomer({
        email: `dva+${Date.now()}@example.com`,
        firstName: "Conformance",
        lastName: "Checker",
      });
      const customerCode = customer.body?.data?.customer_code;
      if (customerCode) await client.createDedicatedAccount(customerCode);

      await client.createTransferRecipient({
        name: "Conformance Checker",
        accountNumber: "0000000000",
        bankCode: "057",
      });

      const refund = await client.refund(reference);
      const refundCode = machineReadableReason(refund.body);
      checks.push(
        refund.status >= 400 && typeof refund.body?.message === "string"
          ? refundOutcomeAdvisory(refund.body.message, refundCode)
          : apiObservationUnavailable(
            "refund-ambiguity",
            "Refund response could not be observed",
            "A rejected refund response is required before its outcome format can be assessed.",
            `POST /refund → ${refund.status ? `HTTP ${refund.status}` : "transport failure"}`,
          ),
      );
    }

    report.lifecycle.calls = client.calls;
  } else {
    report.lifecycle.skippedReason = opts.secretKey === DEMO_SECRET
      ? "The bundled target secret signs local probe deliveries only, so no calls were made " +
        "to api.paystack.co. Endpoint checks still run in full using a synthetic reference."
      : "No test secret key supplied, so no calls were made to api.paystack.co. The webhook " +
        "probes below still run in full, using a synthetic reference. Supply an sk_test_ key " +
        "to add the live lifecycle trace and the three advisory checks that read real responses.";
  }

  if (opts.webhookUrl) {
    // Sample targets use their shared secret.
    const signingKey = opts.demoTarget ? DEMO_SECRET : (opts.secretKey ?? DEMO_SECRET);
    const ctx: ProbeContext = {
      webhookUrl: opts.webhookUrl,
      secretKey: signingKey,
      reference,
      amountKobo,
      email,
      stateUrl: opts.stateUrl,
      allowPrivateTargets: opts.allowPrivateTargets ?? false,
    };

    const outcome = await signatureChecks(ctx);

    if ("blocked" in outcome) {
      checks.push(outcome.blocked);
      report.blocked = true;
    } else {
      checks.push(...outcome.checks);

      checks.push(await replayCheck(ctx));

      const event = chargeSuccessEvent(ctx);
      const enc = encodings(event, signingKey);
      const timing: Delivery[] = [
        await deliver(ctx.webhookUrl, "timing sample 1", enc.compact.raw, enc.compact.sig, ctx.allowPrivateTargets),
        await deliver(ctx.webhookUrl, "timing sample 2", enc.compact.raw, enc.compact.sig, ctx.allowPrivateTargets),
      ];
      checks.push(latencyCheck(timing));
      checks.push(serverSideVerifyCheck(timing));
    }
  }

  for (const c of checks) report.summary[c.status]++;
  return report;
}

function unpaidStatusAdvisory(observedStatus: string | undefined, reference: string): CheckResult {
  const s = observedStatus ?? "(no status returned)";
  const terminalLooking = s === "failed" || s === "abandoned";
  return {
    id: "abandoned-terminal",
    title: "Non-terminal statuses are not failures",
    stake: "Treating an unresolved payment as failed can strand a valid transaction.",
    status: "warn",
    confidence: "advisory",
    summary:
      `A transaction was initialised and deliberately left unpaid. GET /transaction/verify ` +
      `returned status "${s}". ` +
      (terminalLooking
        ? `This does not prove the payment has failed. The customer may still complete checkout.`
        : `Check how your code handles this value before closing the payment.`),
    evidence: [`reference ${reference} → verify status "${s}"`],
    remediation:
      "Only mark a charge as failed after an explicit terminal signal. Retry unresolved attempts " +
      "for a bounded period.",
  };
}

function koboAdvisory(sentKobo: number, initData: any, verifiedKobo: number | undefined): CheckResult {
  const naira = sentKobo / 100;
  return {
    id: "kobo-naira",
    title: "Amounts are in kobo, everywhere",
    stake: "A missed unit conversion changes the amount by 100×.",
    status: "warn",
    confidence: "advisory",
    summary:
      `This run sent amount=${sentKobo} to mean ₦${naira.toLocaleString()}. Paystack echoed back ` +
      `${verifiedKobo ?? "—"}. Both values are in kobo, although the field is named "amount".`,
    evidence: [
      `POST /transaction/initialize → amount: ${sentKobo} (kobo) = ₦${naira.toLocaleString()}`,
      `GET /transaction/verify → amount: ${verifiedKobo ?? "—"} (kobo)`,
      initData?.access_code ? `access_code: ${initData.access_code}` : "",
    ].filter(Boolean),
    remediation:
      "Convert at the provider boundary and include the unit in variable names, such as `amountKobo`.",
  };
}

function machineReadableReason(body: any): string | undefined {
  const value = body?.code ?? body?.reason ?? body?.data?.code ?? body?.data?.reason;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function refundOutcomeAdvisory(message: string, reasonCode?: string): CheckResult {
  const hasCode = Boolean(reasonCode);
  return {
    id: "refund-ambiguity",
    title: hasCode ? "Refund reason code observed" : "Refund outcomes are not machine-readable",
    stake: hasCode
      ? "Stable reason codes make refund retry decisions safer."
      : "An unclear refund result makes retry decisions unsafe.",
    status: "warn",
    confidence: "advisory",
    summary: hasCode
      ? `The rejected refund included reason code "${reasonCode}" alongside message: "${message}".`
      : `The rejected refund returned only the message "${message}". No stable reason code was observed.`,
    evidence: [
      `POST /refund → message: "${message}"`,
      ...(reasonCode ? [`POST /refund → reason code: "${reasonCode}"`] : []),
    ],
    remediation: hasCode
      ? "Branch on the documented reason code and retain unknown as a safe fallback."
      : "Track refunds as submitted, rejected, or unknown. Do not retry an unknown result automatically.",
  };
}

function apiObservationUnavailable(
  id: string,
  title: string,
  summary: string,
  evidence: string,
): CheckResult {
  return {
    id,
    title,
    stake: "Missing API evidence must not be treated as a platform behaviour.",
    status: "unknown",
    confidence: "inconclusive",
    summary,
    evidence: [evidence],
    remediation: "Check the API trace, correct the failed request, and run the audit again.",
  };
}
