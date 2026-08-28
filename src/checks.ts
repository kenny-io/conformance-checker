import { signPayload } from "./paystack.ts";
import { accepted, chargeSuccessEvent, deliver, encodings, rejected, type Delivery } from "./probe.ts";
import { requestUrl } from "./safe-http.ts";
import type { CheckResult } from "./types.ts";

const fmt = (d: Delivery) =>
  d.transportError
    ? `${d.label}: transport error — ${d.transportError}`
    : `${d.label}: HTTP ${d.status} in ${d.ms}ms${d.responseSnippet ? ` — "${d.responseSnippet.replace(/\s+/g, " ").slice(0, 80)}"` : ""}`;

export interface ProbeContext {
  webhookUrl: string;
  secretKey: string;
  reference: string;
  amountKobo: number;
  email: string;
  stateUrl?: string;
  allowPrivateTargets?: boolean;
}

export type SignatureOutcome =
  | { blocked: CheckResult }
  | { checks: CheckResult[] };

export async function signatureChecks(ctx: ProbeContext): Promise<SignatureOutcome> {
  const signatureEvent = chargeSuccessEvent({ ...ctx, reference: `${ctx.reference}_signature` });
  const bodyEvent = chargeSuccessEvent({ ...ctx, reference: `${ctx.reference}_raw_body` });
  const signatureEncoding = encodings(signatureEvent, ctx.secretKey);
  const bodyEncoding = encodings(bodyEvent, ctx.secretKey);

  const control = await deliver(
    ctx.webhookUrl,
    "valid signature control",
    signatureEncoding.compact.raw,
    signatureEncoding.compact.sig,
    ctx.allowPrivateTargets,
  );
  const bad = await deliver(
    ctx.webhookUrl,
    "invalid signature",
    signatureEncoding.compact.raw,
    signPayload(signatureEncoding.compact.raw, "sk_test_deliberately_the_wrong_secret"),
    ctx.allowPrivateTargets,
  );
  const pretty = await deliver(
    ctx.webhookUrl,
    "valid signature, pretty-printed body",
    bodyEncoding.pretty.raw,
    bodyEncoding.pretty.sig,
    ctx.allowPrivateTargets,
  );
  const compact = await deliver(
    ctx.webhookUrl,
    "valid signature, compact body",
    bodyEncoding.compact.raw,
    bodyEncoding.compact.sig,
    ctx.allowPrivateTargets,
  );

  const evidence = [fmt(control), fmt(bad), fmt(compact), fmt(pretty)];

  if ([control, bad, compact, pretty].some((delivery) => delivery.transportError)) {
    return {
      blocked: {
        id: "incomplete-delivery",
        title: "No verdict possible — a probe did not complete",
        stake: "Without signature verification, forged events may reach payment logic.",
        status: "unknown",
        confidence: "inconclusive",
        summary: `At least one required delivery to ${ctx.webhookUrl} did not complete. ` +
          "The checker needs every probe before it can assess signature handling.",
        evidence,
        remediation: "Restore reliable delivery, then re-run the complete probe set.",
      },
    };
  }

  if (!accepted(control) && !accepted(compact) && !accepted(pretty)) {
    return {
      blocked: {
        id: "precondition-signing-secret",
        title: "No verdict possible — a correctly-signed event was rejected",
        stake: "Downstream results would be unreliable if valid events never reach the handler.",
        status: "unknown",
        confidence: "inconclusive",
        summary:
          `Every correctly signed control was rejected (first response: HTTP ${control.status}). The endpoint ` +
          "did not process them, so the remaining checks were skipped. The supplied key may not " +
          "match the key used by the endpoint.",
        evidence,
        remediation:
          "Confirm that the endpoint uses this key to verify `x-paystack-signature`, then run the " +
          "audit again. If an allowlist or firewall blocks the probes, allow the checker first.",
      },
    };
  }

  const results: CheckResult[] = [];

  if (accepted(control) && accepted(bad)) {
    results.push({
      id: "signature-verification",
      title: "Signature verification",
      stake: "Without signature verification, forged events may reach payment logic.",
      status: "fail",
      confidence: "inferred",
      summary:
        "A deliberately mis-signed event returned 2xx. The endpoint may be processing events " +
        "without verifying `x-paystack-signature`.",
      evidence,
      caveats: [
        "A 2xx can legitimately mean 'rejected, but acknowledged so Paystack stops retrying'. " +
          "That is a real pattern and this probe cannot see through it.",
        "Confirm by checking whether the mis-signed event actually changed state on your side.",
      ],
      remediation:
        "Verify HMAC-SHA512 over the raw body before processing the event. Compare signatures " +
        "with `crypto.timingSafeEqual`.",
    });
  } else if (accepted(control) && rejected(bad)) {
    results.push({
      id: "signature-verification",
      title: "Signature verification",
      stake: "Without signature verification, forged events may reach payment logic.",
      status: "pass",
      confidence: "proven",
      summary: `A mis-signed event was rejected with HTTP ${bad.status}. The endpoint checks the signature.`,
      evidence,
    });
  } else {
    results.push({
      id: "signature-verification",
      title: "Signature verification",
      stake: "Without signature verification, forged events may reach payment logic.",
      status: "unknown",
      confidence: "inconclusive",
      summary:
        "The valid and invalid signature controls were both rejected, so the response difference " +
        "needed for a signature verdict was not observed.",
      evidence,
      remediation: "Confirm the endpoint accepts the valid control, then run the audit again.",
    });
  }

  const verifies = accepted(control) && rejected(bad);
  if (!verifies) {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Re-serialising JSON can reject a correctly signed event.",
      status: "unknown",
      confidence: "inconclusive",
      summary:
        "This check requires working signature verification. Fix the signature check, then run " +
        "the audit again.",
      evidence,
    });
    return { checks: results };
  }

  if (accepted(compact) && accepted(pretty)) {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Re-serialising JSON can reject a correctly signed event.",
      status: "pass",
      confidence: "proven",
      summary:
        "Both a compact and a pretty-printed body verified successfully against signatures " +
        "computed over their exact bytes. The endpoint hashes the body it received.",
      evidence,
    });
  } else if (accepted(compact) && rejected(pretty)) {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Re-serialising JSON can reject a correctly signed event.",
      status: "fail",
      confidence: "proven",
      summary:
        "A correctly signed event was rejected only when its formatting changed. The endpoint " +
        "appears to hash re-serialised JSON instead of the exact bytes it received.",
      evidence,
      remediation:
        "Capture and hash the raw bytes. In Express: " +
        "`express.json({ verify: (req, _res, buf) => { req.rawBody = buf } })`, then " +
        "`createHmac('sha512', secret).update(req.rawBody)`.",
    });
  } else {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Re-serialising JSON can reject a correctly signed event.",
      status: "warn",
      confidence: "inconclusive",
      summary:
        "The control delivery did not behave as expected, so the formatting result is inconclusive.",
      evidence,
      remediation: "Check the endpoint returns 2xx for a genuinely valid Paystack event first.",
    });
  }

  return { checks: results };
}

export async function replayCheck(ctx: ProbeContext): Promise<CheckResult> {
  const event = chargeSuccessEvent(ctx);
  const enc = encodings(event, ctx.secretKey);

  const base: Omit<CheckResult, "status" | "confidence" | "summary"> = {
    id: "replay-idempotency",
    title: "Idempotency on replayed events",
    stake: "Without an idempotency guard, a retried event can repeat a financial effect.",
    evidence: [],
    remediation:
      "Use the event reference as an idempotency key. Claim it atomically before changing a balance.",
  };

  if (!ctx.stateUrl) {
    return {
      ...base,
      status: "unknown",
      confidence: "inconclusive",
      summary:
        "HTTP responses cannot show whether financial state changed twice. Add a test-state control " +
        "URL to measure the effect of the replay.",
    };
  }

  const beforeReset = await readState(ctx.stateUrl, ctx.allowPrivateTargets);
  if (beforeReset) base.evidence.push(`state before reset: credits ${beforeReset.credits}, balance ${beforeReset.balance}`);

  const reset = await resetState(ctx.stateUrl, ctx.allowPrivateTargets);
  base.evidence.push(reset.evidence);
  if (!reset.ok) {
    return {
      ...base,
      status: "unknown",
      confidence: "inconclusive",
      summary: "The test-state control could not be reset, so existing state might affect the result.",
    };
  }

  const baseline = await readState(ctx.stateUrl, ctx.allowPrivateTargets);
  if (!baseline) {
    return {
      ...base,
      status: "unknown",
      confidence: "inconclusive",
      summary: "The test-state control did not return a valid baseline after reset.",
    };
  }
  base.evidence.push(`baseline after reset: credits ${baseline.credits}, balance ${baseline.balance}`);

  const first = await deliver(ctx.webhookUrl, "first delivery", enc.compact.raw, enc.compact.sig, ctx.allowPrivateTargets);
  const replay = await deliver(ctx.webhookUrl, "identical replay", enc.compact.raw, enc.compact.sig, ctx.allowPrivateTargets);
  base.evidence.push(fmt(first), fmt(replay));

  if (first.transportError || replay.transportError) {
    return {
      ...base,
      status: "unknown",
      confidence: "inconclusive",
      summary: "One of the two replay deliveries did not complete, so the pair cannot support a verdict.",
    };
  }

  if (!accepted(first) || !accepted(replay)) {
    return {
      ...base,
      status: "unknown",
      confidence: "inconclusive",
      summary:
        "Both deliveries must be accepted before their financial effects can be compared. " +
        `The endpoint returned HTTP ${first.status} and HTTP ${replay.status}.`,
    };
  }

  const final = await readState(ctx.stateUrl, ctx.allowPrivateTargets);
  if (!final) {
    return {
      ...base,
      status: "unknown",
      confidence: "inconclusive",
      summary: "The test-state control could not be read after delivery.",
    };
  }

  const creditDelta = final.credits - baseline.credits;
  const balanceDelta = final.balance - baseline.balance;
  base.evidence.push(
    `state delta after 2 identical deliveries: credits +${creditDelta}, balance +${balanceDelta}`,
  );

  if (creditDelta > 1) {
    return {
      ...base,
      status: "fail",
      confidence: "proven",
      summary: `The repeated event produced ${creditDelta} financial effects. The handler is not replay-safe.`,
    };
  }

  if (creditDelta === 1) {
    return {
      ...base,
      status: "pass",
      confidence: "proven",
      summary: "Two accepted deliveries produced one financial effect. The replay was deduplicated.",
    };
  }

  return {
    ...base,
    status: "unknown",
    confidence: "inconclusive",
    summary:
      "Both deliveries were accepted, but the test-state control recorded no financial effect. " +
      "The checker cannot prove replay safety without one observable baseline effect.",
  };
}

export function latencyCheck(deliveries: Delivery[]): CheckResult {
  const timed = deliveries.filter((d) => !d.transportError && accepted(d));
  if (!timed.length) {
    return {
      id: "ack-latency",
      title: "Acknowledges promptly",
      stake: "Paystack documents a 30-second timeout; an unreachable endpoint cannot be timed.",
      status: "unknown",
      confidence: "inconclusive",
      summary: "No accepted delivery completed, so acknowledgement latency could not be measured.",
      evidence: deliveries.map(fmt),
      remediation: "Restore reliable delivery, then re-run before drawing a latency verdict.",
    };
  }
  const slowest = Math.max(0, ...timed.map((d) => d.ms));
  const evidence = timed.map(fmt);

  const status = slowest > 8_000 ? "fail" : slowest > 2_000 ? "warn" : "pass";
  return {
    id: "ack-latency",
    title: "Acknowledges promptly",
    stake: "Slow acknowledgements can trigger retries and duplicate processing.",
    status,
    confidence: "proven",
    summary:
      status === "pass"
        ? `Slowest acknowledgement was ${slowest}ms — comfortably inside the timeout.`
        : `Slowest accepted acknowledgement was ${slowest}ms. Work may be delaying the response.`,
    evidence: deliveries.map(fmt),
    remediation: status === "pass" ? undefined : "Return 200 immediately and process the event asynchronously.",
  };
}

export function serverSideVerifyCheck(deliveries: Delivery[]): CheckResult {
  const timed = deliveries.filter((d) => !d.transportError && d.status >= 200 && d.status < 300);
  if (!timed.length) {
    return {
      id: "server-side-verify",
      title: "Confirms the charge with Paystack",
      stake: "Confirm the transaction with Paystack before trusting webhook payment details.",
      status: "unknown",
      confidence: "inconclusive",
      summary: "No accepted timing sample completed, so this weak latency signal cannot be read.",
      evidence: deliveries.map(fmt),
      remediation: "Restore reliable delivery, then inspect the handler for a server-side verify call.",
    };
  }
  const fastest = Math.min(...timed.map((d) => d.ms));
  const looksLocal = timed.length > 0 && fastest < 80;

  return {
    id: "server-side-verify",
    title: "Confirms the charge with Paystack",
    stake: "Confirm the transaction with Paystack before trusting webhook payment details.",
    status: looksLocal ? "warn" : "pass",
    confidence: "inferred",
    summary: looksLocal
      ? `Accepted events came back in as little as ${fastest}ms, which is faster than a round-trip ` +
        `to api.paystack.co usually completes. The handler may be trusting the event without ` +
        `confirming the transaction.`
      : `Accepted events took at least ${fastest}ms, consistent with an outbound confirmation call.`,
    evidence: timed.map(fmt),
    caveats: [
      "Latency is circumstantial. A cached verify, a co-located server, or a queued confirmation " +
        "would all produce a fast response from a correct integration.",
      "Equally, a slow-but-wrong handler could look like a correct one.",
      "Use this result as a code-review prompt, not a confirmed finding.",
    ],
    remediation: looksLocal
      ? "Call GET /transaction/verify/:reference and trust its amount and status over the webhook body."
      : undefined,
  };
}

async function readState(stateUrl: string, allowPrivateTargets = false): Promise<{ credits: number; balance: number } | null> {
  try {
    // Redirects stay disabled after URL validation.
    const res = await requestUrl(stateUrl, { timeoutMs: 3000, allowPrivateTargets });
    if (!res.ok) return null;
    const body: any = await res.json();
    if (typeof body?.credits !== "number") return null;
    return { credits: body.credits, balance: body.balance ?? 0 };
  } catch {
    return null;
  }
}

async function resetState(
  stateUrl: string,
  allowPrivateTargets = false,
): Promise<{ ok: boolean; evidence: string }> {
  try {
    const res = await requestUrl(stateUrl, { method: "DELETE", timeoutMs: 3000, allowPrivateTargets });
    return {
      ok: res.ok,
      evidence: `state reset: HTTP ${res.status}${res.ok ? "" : " (rejected)"}`,
    };
  } catch (error: any) {
    return { ok: false, evidence: `state reset: transport error — ${error?.message ?? String(error)}` };
  }
}
