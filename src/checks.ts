import { signPayload } from "./paystack.ts";
import { accepted, chargeSuccessEvent, deliver, encodings, rejected, type Delivery } from "./probe.ts";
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
  /** Set when the target exposes /__state — unlocks the ledger-visible checks. */
  stateUrl?: string;
}

/**
 * CHECK 1 + 2 — signature verification, and which body it is computed over.
 *
 * Three deliveries give a truth table that separates the three implementations
 * developers actually ship. This is the check that makes the tool worth existing:
 * it is the only one that can PROVE the bug in Paystack's own documentation.
 *
 *   bad sig   pretty sig   verdict
 *   rejected  accepted     raw-body verification — correct
 *   rejected  rejected     JSON.stringify verification — the documented example
 *   accepted  accepted     no verification at all — critical
 *   accepted  rejected     incoherent — flagged for a human
 */
/** Either the checks ran, or a precondition failed and nothing below can be trusted. */
export type SignatureOutcome =
  | { blocked: CheckResult }
  | { checks: CheckResult[] };

export async function signatureChecks(ctx: ProbeContext): Promise<SignatureOutcome> {
  // Each probe carries its OWN reference. Sharing one would let a correctly
  // idempotent endpoint answer the third probe as a duplicate, and if it signalled
  // that with a non-2xx we would misread it as a signature rejection — failing an
  // integration for being right. Independent references keep the three probes
  // measuring only what they claim to measure.
  const ref = (suffix: string) => ({ ...ctx, reference: `${ctx.reference}_${suffix}` });

  const encControl = encodings(chargeSuccessEvent(ref("sig1")), ctx.secretKey);
  const encBad = encodings(chargeSuccessEvent(ref("sig2")), ctx.secretKey);
  const encPretty = encodings(chargeSuccessEvent(ref("sig3")), ctx.secretKey);

  const control = await deliver(ctx.webhookUrl, "valid signature, compact body", encControl.compact.raw, encControl.compact.sig);
  const bad = await deliver(
    ctx.webhookUrl,
    "invalid signature",
    encBad.compact.raw,
    signPayload(encBad.compact.raw, "sk_test_deliberately_the_wrong_secret"),
  );
  const pretty = await deliver(ctx.webhookUrl, "valid signature, pretty-printed body", encPretty.pretty.raw, encPretty.pretty.sig);

  const evidence = [fmt(control), fmt(bad), fmt(pretty)];

  if (control.transportError) {
    return {
      blocked: {
        id: "unreachable",
        title: "Endpoint unreachable",
        stake: "An unverified webhook endpoint lets anyone credit any account.",
        status: "unknown",
        confidence: "inconclusive",
        summary: `Could not reach ${ctx.webhookUrl}. Nothing was tested.`,
        evidence,
        remediation: "Check the URL is publicly reachable and accepting POST.",
      },
    };
  }

  // ── PRECONDITION ──────────────────────────────────────────────────────────
  // Both correctly-signed probes were rejected. The payload never reached the
  // handler, so every check below would be measuring the door, not the room.
  //
  // This has to be a hard stop rather than a set of failures, because the
  // downstream checks fail GREEN when it happens: "signature verification"
  // passes on the strength of the mis-signed event being rejected (so was the
  // valid one), and the replay check reads "credited 0 times" as correct
  // deduplication when nothing was ever processed. A tool that reports a clean
  // board for an endpoint it never reached is worse than no tool — it is the
  // same silent-green failure this whole project exists to catch.
  if (!accepted(control) && !accepted(pretty)) {
    return {
      blocked: {
        id: "precondition-signing-secret",
        title: "No verdict possible — a correctly-signed event was rejected",
        stake: "Every check below would report a false result, most of them green.",
        status: "unknown",
        confidence: "inconclusive",
        summary:
          `Both correctly-signed probes were rejected (HTTP ${control.status}). The endpoint ` +
          "never processed anything, so no conformance verdict can be drawn. The usual cause " +
          "is that the key given here is not the key the endpoint verifies with — a different " +
          "environment, a rotated secret, or a typo. Nothing below was run.",
        evidence,
        remediation:
          "Check that the secret key supplied here is the same one the endpoint uses to " +
          "verify `x-paystack-signature`, then re-run. If the endpoint rejects everything by " +
          "design (an allowlist, or WAF), point the checker at it from a permitted origin.",
      },
    };
  }

  const results: CheckResult[] = [];

  // ── Does it verify at all? ────────────────────────────────────────────────
  if (accepted(bad)) {
    results.push({
      id: "signature-verification",
      title: "Signature verification",
      stake: "An unverified webhook endpoint lets anyone credit any account.",
      status: "fail",
      confidence: accepted(control) ? "inferred" : "proven",
      summary:
        "A deliberately mis-signed event was accepted with a 2xx. The endpoint appears to " +
        "process events without checking `x-paystack-signature`, so anyone who learns the " +
        "URL can post a fabricated `charge.success`.",
      evidence,
      caveats: [
        "A 2xx can legitimately mean 'rejected, but acknowledged so Paystack stops retrying'. " +
          "That is a real pattern and this probe cannot see through it.",
        "Confirm by checking whether the mis-signed event actually changed state on your side.",
      ],
      remediation:
        "Verify HMAC-SHA512 over the raw body before doing any work, and compare with " +
        "crypto.timingSafeEqual — not ==.",
      peekup: {
        commit: "51ad32e",
        note: "Peekup returns 401 on signature mismatch; that is what a passing endpoint looks like.",
      },
    });
  } else {
    results.push({
      id: "signature-verification",
      title: "Signature verification",
      stake: "An unverified webhook endpoint lets anyone credit any account.",
      status: "pass",
      confidence: "proven",
      summary: `A mis-signed event was rejected with HTTP ${bad.status}. The endpoint checks the signature.`,
      evidence,
    });
  }

  // ── Which bytes does it hash? ─────────────────────────────────────────────
  const verifies = !accepted(bad);
  if (!verifies) {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Hashing a re-serialised body silently 401s every real event, then Paystack gives up.",
      status: "unknown",
      confidence: "inconclusive",
      summary:
        "Not applicable while signatures are not being verified at all. Fix the check above, " +
        "then re-run — this probe is the one that tells you whether you fixed it correctly.",
      evidence,
    });
    return { checks: results };
  }

  if (accepted(control) && accepted(pretty)) {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Hashing a re-serialised body silently 401s every real event, then Paystack gives up.",
      status: "pass",
      confidence: "proven",
      summary:
        "Both a compact and a pretty-printed body verified successfully against signatures " +
        "computed over their own bytes. The implementation hashes what was actually received, " +
        "not a re-serialisation of it.",
      evidence,
      peekup: {
        commit: "51ad32e",
        note: "This is the behaviour Peekup had to switch to, via express.json's `verify` callback.",
      },
    });
  } else if (accepted(control) && rejected(pretty)) {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Hashing a re-serialised body silently 401s every real event, then Paystack gives up.",
      status: "fail",
      confidence: "proven",
      summary:
        "A correctly-signed event was REJECTED purely because its bytes were formatted " +
        "differently. The signature is being computed over a re-serialisation of the parsed " +
        "body — `JSON.stringify(req.body)` — which is exactly what Paystack's own webhook " +
        "documentation demonstrates. This endpoint only works while every payload happens to " +
        "survive a JSON round-trip byte-for-byte.",
      evidence,
      remediation:
        "Capture the raw bytes and hash those. In Express: " +
        "`express.json({ verify: (req, _res, buf) => { req.rawBody = buf } })`, then " +
        "`createHmac('sha512', secret).update(req.rawBody)`.",
      peekup: {
        commit: "51ad32e",
        note:
          "Peekup shipped this exact bug. Bank-transfer orders sat in 'confirming' forever " +
          "because every event 401'd until Paystack stopped retrying after 72 hours.",
      },
    });
  } else {
    results.push({
      id: "raw-body-hmac",
      title: "HMAC computed over the raw body",
      stake: "Hashing a re-serialised body silently 401s every real event, then Paystack gives up.",
      status: "warn",
      confidence: "inconclusive",
      summary:
        "The responses do not fit any of the three known implementations — the control " +
        "delivery did not behave as expected, so the pretty-printed result cannot be read.",
      evidence,
      remediation: "Check the endpoint returns 2xx for a genuinely valid Paystack event first.",
    });
  }

  return { checks: results };
}

/**
 * CHECK 3 — replay / idempotency.
 *
 * Honest limitation: a double credit happens in a database this tool cannot see.
 * Against a black-box URL the best available signal is that the endpoint does not
 * ERROR on a replay — which says nothing about whether it credited twice. So the
 * black-box verdict is inconclusive by construction, and the check upgrades itself
 * to proven when the target exposes an introspection endpoint.
 */
export async function replayCheck(ctx: ProbeContext): Promise<CheckResult> {
  const event = chargeSuccessEvent(ctx);
  const enc = encodings(event, ctx.secretKey);

  const first = await deliver(ctx.webhookUrl, "first delivery", enc.compact.raw, enc.compact.sig);
  const replay = await deliver(ctx.webhookUrl, "identical replay", enc.compact.raw, enc.compact.sig);
  const evidence = [fmt(first), fmt(replay)];

  const base: Omit<CheckResult, "status" | "confidence" | "summary"> = {
    id: "replay-idempotency",
    title: "Idempotency on replayed events",
    stake:
      "Paystack retries an unacknowledged event every 3 minutes, then hourly for 72 hours. " +
      "A non-idempotent handler credits the wallet once per retry.",
    evidence,
    remediation:
      "Key on the event reference and claim it atomically before touching a balance — " +
      "a conditional UPDATE that returns zero rows on the second attempt.",
    peekup: {
      commit: "server/routes.ts",
      note:
        "Peekup's claimWalletTransaction() atomically claims a PENDING transaction so a " +
        "webhook racing its own verify endpoint cannot double-credit.",
    },
  };

  if (ctx.stateUrl) {
    const state = await readState(ctx.stateUrl);
    if (state) {
      evidence.push(`ledger after 2 identical deliveries: credited ${state.credits} time(s), balance ${state.balance}`);
      const doubled = state.credits > 1;
      return {
        ...base,
        status: doubled ? "fail" : "pass",
        confidence: "proven",
        summary: doubled
          ? `The same event was credited ${state.credits} times. In production Paystack's retry ` +
            `policy would do this to you without anyone touching the system.`
          : "The replayed event was recognised and not credited a second time.",
      };
    }
  }

  return {
    ...base,
    status: "unknown",
    confidence: "inconclusive",
    summary:
      "Both deliveries were accepted, which is the correct response either way — an idempotent " +
      "handler and a double-crediting one are indistinguishable from outside. This tool will not " +
      "guess about a money bug. Verify by checking whether the balance moved twice, or expose a " +
      "read-only state endpoint and re-run with --state-url.",
  };
}

/** CHECK 4 — how fast the endpoint acknowledges. Fully observable. */
export function latencyCheck(deliveries: Delivery[]): CheckResult {
  const timed = deliveries.filter((d) => !d.transportError);
  const slowest = Math.max(0, ...timed.map((d) => d.ms));
  const evidence = timed.map(fmt);

  // Paystack documents a 30s request timeout in test mode.
  const status = slowest > 10_000 ? "fail" : slowest > 2_000 ? "warn" : "pass";
  return {
    id: "ack-latency",
    title: "Acknowledges promptly",
    stake:
      "Paystack documents a 30-second timeout. A handler that does its work before replying " +
      "eventually times out, which Paystack reads as failure and retries — amplifying any " +
      "idempotency bug you already have.",
    status,
    confidence: "proven",
    summary:
      status === "pass"
        ? `Slowest acknowledgement was ${slowest}ms — comfortably inside the timeout.`
        : `Slowest acknowledgement was ${slowest}ms. Long-running work appears to happen before the response.`,
    evidence,
    remediation: status === "pass" ? undefined : "Return 200 immediately and process the event asynchronously.",
  };
}

/**
 * CHECK 5 — does the handler verify server-side, or trust the payload?
 *
 * Deliberately INFERRED, never proven. A handler that calls /transaction/verify makes
 * an outbound TLS round-trip to api.paystack.co before replying; one that trusts the
 * webhook body does not. That shows up as a latency floor. It is a real signal and a
 * weak one, and the report says so rather than dressing it up.
 */
export function serverSideVerifyCheck(deliveries: Delivery[]): CheckResult {
  const timed = deliveries.filter((d) => !d.transportError && d.status >= 200 && d.status < 300);
  const fastest = timed.length ? Math.min(...timed.map((d) => d.ms)) : 0;
  const looksLocal = timed.length > 0 && fastest < 80;

  return {
    id: "server-side-verify",
    title: "Confirms the charge with Paystack",
    stake:
      "A webhook body is an assertion from the network. Only /transaction/verify is authoritative.",
    status: looksLocal ? "warn" : "pass",
    confidence: "inferred",
    summary: looksLocal
      ? `Accepted events came back in as little as ${fastest}ms, which is faster than a round-trip ` +
        `to api.paystack.co usually completes. That is consistent with trusting the payload rather ` +
        `than confirming it.`
      : `Accepted events took at least ${fastest}ms, consistent with an outbound confirmation call.`,
    evidence: timed.map(fmt),
    caveats: [
      "Latency is circumstantial. A cached verify, a co-located server, or a queued confirmation " +
        "would all produce a fast response from a correct integration.",
      "Equally, a slow-but-wrong handler could look like a correct one.",
      "Treat this as a prompt to check the code, not as a finding.",
    ],
    remediation: looksLocal
      ? "Call GET /transaction/verify/:reference and trust its amount and status over the webhook body."
      : undefined,
  };
}

async function readState(stateUrl: string): Promise<{ credits: number; balance: number } | null> {
  try {
    // redirect: "manual" — a public URL that 302s to 169.254.169.254 must not be
    // followed past the gate that already vetted the original URL.
    const res = await fetch(stateUrl, { signal: AbortSignal.timeout(5000), redirect: "manual" });
    if (!res.ok) return null;
    const body: any = await res.json();
    if (typeof body?.credits !== "number") return null;
    return { credits: body.credits, balance: body.balance ?? 0 };
  } catch {
    return null;
  }
}
