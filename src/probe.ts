import { signPayload } from "./paystack.ts";
import { requestUrl } from "./safe-http.ts";

export interface Delivery {
  label: string;
  rawBody: string;
  signature: string | null;
  status: number;
  ms: number;
  responseSnippet: string;
  transportError?: string;
}

/** Deliver a signed JSON event without changing its bytes. */
export async function deliver(
  webhookUrl: string,
  label: string,
  rawBody: string,
  signature: string | null,
  allowPrivateTargets = false,
): Promise<Delivery> {
  const started = Date.now();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "PaystackConformanceChecker/0.1 (+not-paystack)",
  };
  if (signature !== null) headers["x-paystack-signature"] = signature;

  try {
    const res = await requestUrl(webhookUrl, {
      method: "POST",
      headers,
      body: rawBody,
      timeoutMs: 10_000,
      allowPrivateTargets,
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

/** Build a representative charge.success event. */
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

/** Sign the same JSON value with compact and pretty byte encodings. */
export function encodings(event: unknown, secretKey: string) {
  const compact = JSON.stringify(event);
  const pretty = JSON.stringify(event, null, 2);
  return {
    compact: { raw: compact, sig: signPayload(compact, secretKey) },
    pretty: { raw: pretty, sig: signPayload(pretty, secretKey) },
  };
}
