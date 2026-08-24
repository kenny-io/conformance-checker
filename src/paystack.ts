import crypto from "node:crypto";
import type { ApiCall } from "./types.ts";

const API_BASE = "https://api.paystack.co";

/**
 * Refuse to run against anything but a test key.
 *
 * This is a guard in the code, not a line in a README, because the failure mode it
 * prevents is "a tool that moves real money by accident". A live key is rejected
 * before a single request is built.
 */
export class LiveKeyRefused extends Error {
  constructor(prefix: string) {
    super(
      `Refusing to run: this looks like a LIVE key (${prefix}…). ` +
        `This tool initialises real transactions and must only ever be pointed at test mode. ` +
        `Use the sk_test_… key from Dashboard → Settings → API Keys & Webhooks.`,
    );
    this.name = "LiveKeyRefused";
  }
}

export function assertTestKey(secretKey: string): void {
  const key = secretKey.trim();
  if (!key) throw new Error("No Paystack secret key supplied.");
  if (!key.startsWith("sk_test_")) {
    throw new LiveKeyRefused(key.slice(0, 7));
  }
}

/** Redact anything that looks like a key before it reaches a log or the browser. */
export function redact(value: unknown): unknown {
  const seen = JSON.stringify(value ?? null);
  if (!seen) return value;
  return JSON.parse(seen.replace(/\b(sk|pk)_(test|live)_[A-Za-z0-9]+/g, "$1_$2_***REDACTED***"));
}

export class PaystackClient {
  readonly calls: ApiCall[] = [];

  constructor(private readonly secretKey: string) {
    assertTestKey(secretKey);
  }

  async request(
    method: string,
    path: string,
    opts: { body?: unknown; note: string },
  ): Promise<{ ok: boolean; status: number; body: any }> {
    const started = Date.now();
    let status = 0;
    let body: any = null;

    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          "Content-Type": "application/json",
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(20_000),
      });
      status = res.status;
      const raw = await res.text();
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        // A non-JSON 2xx is itself worth showing in the trace rather than throwing.
        body = { _nonJsonResponse: raw.slice(0, 400) };
      }
    } catch (err: any) {
      body = { _transportError: err?.message ?? String(err) };
    }

    const call: ApiCall = {
      method,
      path,
      requestBody: opts.body === undefined ? undefined : redact(opts.body),
      httpStatus: status,
      ok: status >= 200 && status < 300 && body?.status !== false,
      responseBody: redact(trimBody(body)),
      ms: Date.now() - started,
      note: opts.note,
    };
    this.calls.push(call);
    return { ok: call.ok, status, body };
  }

  initializeTransaction(input: { email: string; amountKobo: number; reference: string }) {
    return this.request("POST", "/transaction/initialize", {
      note:
        "The one call every Paystack integration makes. Note the amount is in KOBO — " +
        "₦50.00 is 5000. Getting this wrong by 100× is check `kobo-naira`.",
      body: {
        email: input.email,
        amount: input.amountKobo,
        reference: input.reference,
        currency: "NGN",
      },
    });
  }

  verifyTransaction(reference: string) {
    return this.request("GET", `/transaction/verify/${encodeURIComponent(reference)}`, {
      note:
        "The authoritative answer to 'did the money arrive'. An initialised-but-unpaid " +
        "transaction comes back with a NON-terminal status — see check `abandoned-terminal`.",
    });
  }

  listBanks() {
    return this.request("GET", "/bank?country=nigeria&perPage=5", {
      note: "Read-only. Confirms the key works and the account is reachable.",
    });
  }

  createCustomer(input: { email: string; firstName: string; lastName: string }) {
    return this.request("POST", "/customer", {
      note: "Customers are the anchor for dedicated virtual accounts (bank-transfer collection).",
      body: { email: input.email, first_name: input.firstName, last_name: input.lastName },
    });
  }

  createDedicatedAccount(customerCode: string) {
    return this.request("POST", "/dedicated_account", {
      note:
        "Bank-transfer collection. In test mode the provider must be `test-bank`; " +
        "`wema-bank`/`titan-bank` are live-only and this is a common first-run 400.",
      body: { customer: customerCode, preferred_bank: "test-bank" },
    });
  }

  createTransferRecipient(input: { name: string; accountNumber: string; bankCode: string }) {
    return this.request("POST", "/transferrecipient", {
      note:
        "Payouts. Creating a recipient succeeds in test mode; actually sending money is " +
        "gated separately, which is where a payouts integration usually discovers it is blocked.",
      body: {
        type: "nuban",
        name: input.name,
        account_number: input.accountNumber,
        bank_code: input.bankCode,
        currency: "NGN",
      },
    });
  }

  refund(reference: string) {
    return this.request("POST", "/refund", {
      note:
        "Attempted against an UNPAID transaction on purpose: the rejection message is the " +
        "only thing distinguishing 'not refundable' from 'already refunded', and integrations " +
        "have to string-match it to avoid double refunds.",
      body: { transaction: reference },
    });
  }
}

/** Keep the trace readable — deep provider payloads get truncated, not dropped. */
function trimBody(body: any): unknown {
  if (body == null) return body;
  const json = JSON.stringify(body);
  if (json.length <= 2000) return body;
  return { _truncated: true, _originalLength: json.length, raw: json.slice(0, 2000) + "…" };
}

/** Paystack's own scheme: HMAC-SHA512 of the raw payload bytes, keyed by the secret. */
export function signPayload(rawBody: string, secretKey: string): string {
  return crypto.createHmac("sha512", secretKey).update(rawBody).digest("hex");
}
