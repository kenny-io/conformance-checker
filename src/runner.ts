import { PaystackClient } from "./paystack.ts";
import { chargeSuccessEvent, deliver, encodings, type Delivery } from "./probe.ts";
import { latencyCheck, replayCheck, serverSideVerifyCheck, signatureChecks, type ProbeContext } from "./checks.ts";
import { DEMO_SECRET } from "./targets/shared.ts";
import type { CheckResult, RunReport } from "./types.ts";

export interface RunOptions {
  secretKey?: string;
  webhookUrl?: string;
  stateUrl?: string;
  /** ₦50.00 by default. Test mode, never settled — no real money moves. */
  amountKobo?: number;
  email?: string;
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

  // ── Phase 1 — real traffic against api.paystack.co ────────────────────────
  let reference = `conformance_demo_${Date.now()}`;
  let client: PaystackClient | null = null;

  if (opts.secretKey) {
    client = new PaystackClient(opts.secretKey); // throws LiveKeyRefused on sk_live_
    report.lifecycle.ran = true;
    reference = `pcc_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    report.lifecycle.reference = reference;

    await client.listBanks();
    const init = await client.initializeTransaction({ email, amountKobo, reference });

    // Verify the transaction we just created but never paid. Whatever Paystack
    // reports here is the ground truth for the `abandoned` advisory below — we
    // report the observed status rather than assuming what it will be.
    const verified = await client.verifyTransaction(reference);
    checks.push(unpaidStatusAdvisory(verified.body?.data?.status, reference));
    checks.push(koboAdvisory(amountKobo, init.body?.data, verified.body?.data?.amount));

    // Exercise the wider surface so the trace shows more than one endpoint.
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

    // Expected to be rejected — the rejection text is the finding.
    const refund = await client.refund(reference);
    checks.push(refundAmbiguityAdvisory(refund.body?.message));

    report.lifecycle.calls = client.calls;
  } else {
    report.lifecycle.skippedReason =
      "No test secret key supplied, so no calls were made to api.paystack.co. The webhook " +
      "probes below still run in full, using a synthetic reference. Supply an sk_test_ key " +
      "to add the live lifecycle trace and the three advisory checks that read real responses.";
  }

  // ── Phase 2 — crafted deliveries at the developer's endpoint ──────────────
  if (opts.webhookUrl) {
    // Signing key: the developer's real test key when we have it, so the signatures
    // we send are the ones their endpoint actually expects.
    // The bundled demo targets verify with their own fixed secret, so they must be
    // signed with that one — otherwise supplying a real key makes every probe 401
    // and the demo silently reports a clean board for an endpoint it never reached.
    // A real target is signed with the developer's key, which is what it expects.
    const signingKey = isDemoTarget(opts.webhookUrl) ? DEMO_SECRET : (opts.secretKey ?? DEMO_SECRET);
    const ctx: ProbeContext = {
      webhookUrl: opts.webhookUrl,
      secretKey: signingKey,
      reference,
      amountKobo,
      email,
      stateUrl: opts.stateUrl,
    };

    if (ctx.stateUrl) await resetState(ctx.stateUrl);

    const outcome = await signatureChecks(ctx);

    if ("blocked" in outcome) {
      // A precondition failed. Report that one fact and run nothing else — the
      // remaining checks would report false results, and most of them would be
      // green. See the PRECONDITION comment in checks.ts.
      checks.push(outcome.blocked);
      report.blocked = true;
    } else {
      checks.push(...outcome.checks);

      if (ctx.stateUrl) await resetState(ctx.stateUrl);
      checks.push(await replayCheck(ctx));

      // Re-time a couple of clean deliveries for the latency-derived checks.
      const event = chargeSuccessEvent(ctx);
      const enc = encodings(event, signingKey);
      const timing: Delivery[] = [
        await deliver(ctx.webhookUrl, "timing sample 1", enc.compact.raw, enc.compact.sig),
        await deliver(ctx.webhookUrl, "timing sample 2", enc.compact.raw, enc.compact.sig),
      ];
      checks.push(latencyCheck(timing));
      checks.push(serverSideVerifyCheck(timing));
    }
  }

  for (const c of checks) report.summary[c.status]++;
  return report;
}

/**
 * Reports the status Paystack ACTUALLY returned for an initialised-but-unpaid
 * transaction, rather than asserting what it will be. The point stands whatever the
 * string is: this status is not a terminal failure, and integrations that treat it
 * as one mark good transactions dead.
 */
function unpaidStatusAdvisory(observedStatus: string | undefined, reference: string): CheckResult {
  const s = observedStatus ?? "(no status returned)";
  const terminalLooking = s === "failed" || s === "abandoned";
  return {
    id: "abandoned-terminal",
    title: "Non-terminal statuses are not failures",
    stake: "Treating a pending status as terminal marks live transactions dead and strands customers.",
    status: "warn",
    confidence: "advisory",
    summary:
      `A transaction was initialised and deliberately left unpaid. GET /transaction/verify ` +
      `returned status "${s}". ` +
      (terminalLooking
        ? `That reads like a failure and is not one — the customer may still be on the checkout page, ` +
          `and this transaction can still succeed. Any code branching on "failed" needs to distinguish ` +
          `"the charge was declined" from "nothing has happened yet".`
        : `Check how your code branches on this value before deciding a payment is dead.`),
    evidence: [`reference ${reference} → verify status "${s}"`],
    remediation:
      "Only treat a charge as permanently failed on an explicit terminal signal, and give " +
      "unresolved attempts a bounded retry window rather than an immediate FAILED.",
    peekup: {
      commit: "f4914ae",
      note:
        "Peekup treated this as terminal, marked good transactions FAILED, and had to add a " +
        "`definitiveFailure` flag plus a 30-minute give-up window to unpick it.",
    },
  };
}

/** The unit trap, shown with the real numbers from the real response. */
function koboAdvisory(sentKobo: number, initData: any, verifiedKobo: number | undefined): CheckResult {
  const naira = sentKobo / 100;
  return {
    id: "kobo-naira",
    title: "Amounts are in kobo, everywhere",
    stake: "A 100× error in either direction is the most expensive typo in this API.",
    status: "warn",
    confidence: "advisory",
    summary:
      `This run sent amount=${sentKobo} to mean ₦${naira.toLocaleString()}. Paystack echoed back ` +
      `${verifiedKobo ?? "—"}. Both request and response are in kobo; nothing in the payload says so, ` +
      `and the field is named "amount" on both sides. If your ledger stores Naira you are converting ` +
      `at every boundary, and every missed conversion is off by 100×.`,
    evidence: [
      `POST /transaction/initialize → amount: ${sentKobo} (kobo) = ₦${naira.toLocaleString()}`,
      `GET /transaction/verify → amount: ${verifiedKobo ?? "—"} (kobo)`,
      initData?.access_code ? `access_code: ${initData.access_code}` : "",
    ].filter(Boolean),
    remediation:
      "Convert once, at the provider boundary, and name the variables for their unit " +
      "(`amountKobo`, not `amount`).",
    peekup: {
      commit: "437bcb8",
      note:
        "Peekup leaked a /100 into rider-facing withdrawal text — a ₦3,700 payout displayed as ₦37. " +
        "The confusion was persistent enough that the unit rule is now a standing project rule.",
    },
  };
}

/** Refund outcomes are three-way ambiguous and only the message distinguishes them. */
function refundAmbiguityAdvisory(message: string | undefined): CheckResult {
  return {
    id: "refund-ambiguity",
    title: "Refund outcomes are not machine-readable",
    stake: "Retrying an ambiguous refund refunds twice; not retrying strands a customer.",
    status: "warn",
    confidence: "advisory",
    summary:
      `A refund was attempted against an unpaid transaction and rejected with: "${message ?? "(no message)"}". ` +
      `The distinction that matters — "this refund never happened, safe to retry" versus "a refund " +
      "already exists, do NOT retry" — is carried only in that English sentence. There is no stable ` +
      `code to branch on.`,
    evidence: [`POST /refund → message: "${message ?? "(none)"}"`],
    remediation:
      "Treat refunds as three-way: submitted / definitively-rejected / unknown. Never unwind on unknown.",
    peekup: {
      commit: "server/lib/payments.ts",
      note:
        'Peekup string-matches the message for "already" / "revers" / "duplicate" to avoid ' +
        "double-refunding. That is load-bearing production logic built on prose.",
    },
  };
}

async function resetState(stateUrl: string): Promise<void> {
  try {
    // redirect: "manual" for the same reason as readState — see checks.ts.
    await fetch(stateUrl, { method: "DELETE", signal: AbortSignal.timeout(3000), redirect: "manual" });
  } catch {
    /* target may not support reset; checks degrade to inconclusive */
  }
}

/**
 * Is this one of the demo targets we ship? They verify with DEMO_SECRET, so the
 * checker has to sign for them with the same value regardless of what key the
 * developer supplied for the live API half.
 */
function isDemoTarget(url: string): boolean {
  try {
    const u = new URL(url);
    if (/\/demo\/(broken|fixed)\/webhook$/.test(u.pathname)) return true;
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    return local && (u.port === "4001" || u.port === "4002");
  } catch {
    return false;
  }
}
