import { signPayload } from "./paystack.ts";

export interface Delivery {
  label: string;
  rawBody: string;
  signature: string | null;
  status: number;
  ms: number;
  responseSnippet: string;
  transportError?: string;
}

/**
 * Deliver one crafted event to the target, exactly the way Paystack would: POST,
 * application/json, the signature in `x-paystack-signature`, and the body sent as
 * the precise bytes we signed.
 *
 * `rawBody` is a string, never an object, because the entire point of the headline
 * check is that the bytes on the wire differ from any re-serialisation of them.
 */
export async function deliver(
  webhookUrl: string,
  label: string,
  rawBody: string,
  signature: string | null,
): Promise<Delivery> {
  const started = Date.now();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "PaystackConformanceChecker/0.1 (+not-paystack)",
  };
  if (signature !== null) headers["x-paystack-signature"] = signature;

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(35_000),
      redirect: "manual",
    });
    const text = await res.text().catch(() => "");
    return {
      label,
      rawBody,
      signature,
      status: res.status,
      ms: Date.now() - started,
      responseSnippet: text.slice(0, 200),
    };
  } catch (err: any) {
    return {
      label,
      rawBody,
      signature,
      status: 0,
      ms: Date.now() - started,
      responseSnippet: "",
      transportError: err?.message ?? String(err),
    };
  }
}

export const accepted = (d: Delivery) => d.status >= 200 && d.status < 300;
export const rejected = (d: Delivery) => d.status >= 400 && d.status < 500;

/**
 * A realistic `charge.success` body.
 *
 * `reference` is a REAL reference from a transaction this tool initialised via
 * /transaction/initialize when a test key was supplied. That matters: an endpoint
 * that verifies server-side can look it up and find it, so a correct integration
 * passes rather than being punished for being correct.
 */
export function chargeSuccessEvent(opts: {
  reference: string;
  amountKobo: number;
  email: string;
}) {
  return {
    event: "charge.success",
    data: {
      id: 3_000_000_000 + Math.floor(Math.random() * 1_000_000),
      domain: "test",
      status: "success",
      reference: opts.reference,
      amount: opts.amountKobo,
      message: null,
      gateway_response: "Successful",
      paid_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      channel: "card",
      currency: "NGN",
      ip_address: "127.0.0.1",
      fees: Math.round(opts.amountKobo * 0.015),
      customer: {
        id: 200_000_000,
        first_name: "Conformance",
        last_name: "Checker",
        email: opts.email,
        customer_code: "CUS_conformance_demo",
      },
      authorization: {
        authorization_code: "AUTH_conformance_demo",
        bin: "408408",
        last4: "4081",
        exp_month: "12",
        exp_year: "2030",
        card_type: "visa",
        bank: "TEST BANK",
        channel: "card",
        reusable: true,
        country_code: "NG",
      },
    },
  };
}

/**
 * The two encodings behind the headline check.
 *
 * `compact` is what `JSON.stringify(obj)` produces. `pretty` is the same object with
 * two-space indentation — same JSON value, different bytes.
 *
 * Sign each over its own bytes and the two implementations diverge:
 *
 *   raw-body verifier      → both signatures check out
 *   JSON.stringify verifier → compact passes, pretty fails, because it hashes
 *                             JSON.stringify(JSON.parse(pretty)) === compact
 *
 * Real Paystack payloads drift from their re-serialisation more subtly — numeric
 * normalisation, \u escapes, key order — so whitespace here is a deliberately
 * amplified version of the same defect. It proves the implementation depends on
 * byte-identical re-serialisation; it does not claim that dependency is being
 * violated in production today. See README, "What the whitespace probe proves".
 */
export function encodings(event: unknown, secretKey: string) {
  const compact = JSON.stringify(event);
  const pretty = JSON.stringify(event, null, 2);
  return {
    compact: { raw: compact, sig: signPayload(compact, secretKey) },
    pretty: { raw: pretty, sig: signPayload(pretty, secretKey) },
  };
}
