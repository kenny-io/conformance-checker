# Setting up a Paystack test business

You need a Paystack business to get test keys. This takes about five minutes and
requires no BVN, bank account, or business documents — **test mode works on an
unverified account**, which is the only mode this tool will run in.

## 1. Create the business

1. Go to <https://dashboard.paystack.com/#/signup>
2. Sign up with any email you control. Use a fresh one if you want this sandbox
   kept separate from a business you already run.
3. Business name: anything — `Conformance Sandbox` is fine.
4. When it asks about business type / compliance documents, **skip**. Those gate
   *live* mode. Test mode is available immediately.

## 2. Get the test keys

1. Dashboard → **Settings** → **API Keys & Webhooks**
   (direct link: <https://dashboard.paystack.com/#/settings/developers>)
2. Confirm the toggle at the top of the dashboard says **Test Mode**.
3. Copy the **Test Secret Key** — it starts with `sk_test_`.

> If the key you copied starts with `sk_live_`, you are on the live tab. The
> checker will refuse it with an explicit error rather than run.

## 3. Keep the key in your shell, not a file

```bash
export PAYSTACK_SECRET_KEY=sk_test_…
# or pass --secret-key=sk_test_… to the CLI
```

The checker does not auto-load `.env` files or search parent directories. For local
browser convenience, `npm run dev` may load a gitignored `.env.local` containing:

```bash
PAYSTACK_PREFILL_TEST_KEY=sk_test_...
```

Production startup does not load that file, and the local prefill endpoint is available
only when private targets are explicitly enabled and the caller is loopback.

## 4. (Optional) Set a test webhook URL

Only needed if you want Paystack itself to call your endpoint. The checker does
**not** need this — it delivers its own correctly-signed events directly, which is
what makes it usable against localhost and staging.

If you do want it: same settings page → **Webhook URL** (the Test Mode field) →
paste your public URL → Save.

## 5. Run

```bash
npm install

# Paystack API checks and webhook audit
npm run check -- --webhook-url=https://your-app.com/webhooks/paystack

# Or use the local web interface
npm run dev
```

## What it will do to your test account

Per run, against `api.paystack.co` in test mode:

| Call | Effect |
|---|---|
| `GET /bank` | read-only |
| `POST /transaction/initialize` | creates one unpaid ₦50 transaction |
| `GET /transaction/verify/:ref` | read-only |
| `POST /customer` | creates one throwaway customer |
| `POST /dedicated_account` | assigns a `test-bank` virtual account to it |
| `POST /transferrecipient` | creates one recipient |
| `POST /refund` | attempted and expected to fail — the error text is the finding |

Nothing is charged, nothing settles, and no transfer is ever initiated. The
transactions are left unpaid on purpose: an initialised-but-unpaid transaction is
exactly the state the `abandoned-terminal` check needs to observe.

## Observed test-mode responses

Observed with a Paystack test account:

| Call | Result |
|---|---|
| `GET /transaction/verify/:ref` on an initialised-but-unpaid transaction | status `"abandoned"` — **not** a terminal failure |
| `POST /refund` against that transaction | HTTP 400, message `"This transaction failed"` — prose, not a code |
| `POST /transferrecipient` in test mode | HTTP 201, works without restriction |

Six of the seven API calls succeeded in the recorded run. `/refund` was rejected
because the transaction was unpaid, which is the response the advisory examines.
