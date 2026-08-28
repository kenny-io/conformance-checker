# Paystack Webhook Conformance Checker

Audit a Paystack webhook before it handles production traffic. The checker sends signed
test events, exercises Paystack's test API when a test key is supplied, and reports what
the available evidence proves.

This is an independent developer tool, not an official Paystack product.

```text
PASS  Signature verification              (proven)
FAIL  HMAC computed over the raw body     (proven)
FAIL  Idempotency on replayed events      (proven)
PASS  Acknowledges promptly               (proven)
WARN  Confirms the charge with Paystack   (inferred)
```

## Quick start

```bash
npm install
npm run dev
```

Open <http://localhost:3000>. Enter a Paystack test key, then audit the included
reference implementation or a test webhook URL you control.

Use `npm run dev` for local targets. Hosted mode accepts public HTTPS targets but
continues to reject private, loopback, link-local, and reserved addresses.

## Deploy to Netlify

The included `netlify.toml` publishes the browser interface and runs the API as a
Netlify Function. Connect the repository to Netlify and deploy with the committed
settings; no dashboard build fields are required.

Netlify-hosted audits accept public HTTPS webhook URLs. Use local development for
localhost or private-network targets.

## What it checks

| Check | What the checker looks for |
|---|---|
| Signature verification | A deliberately invalid signature must be rejected. |
| Raw-body HMAC | Compact and formatted payloads must verify against their exact bytes. |
| Replay safety | The same event must not produce a second financial effect. |
| Acknowledgement time | The endpoint should respond before Paystack's timeout. |
| Server-side verification | Response timing provides a limited signal that the transaction was confirmed with Paystack. |

The checker also reports three Paystack API observations when a test key is supplied:

- the status returned for an initialised but unpaid transaction;
- the kobo values sent to and returned by the API;
- the message returned when a refund is rejected.

## Evidence levels

Every result states how much the checker actually knows:

| Level | Meaning |
|---|---|
| **Proven** | The observed behaviour is conclusive. |
| **Inferred** | The evidence suggests a result but does not prove it. |
| **Inconclusive** | The checker needs more evidence to decide. |
| **Advisory** | A Paystack API behaviour your integration should account for. |

Replay safety requires access to observable state. Without a state URL, an idempotent
handler and a handler that applies the same credit twice can return identical HTTP
responses. In that case the checker reports the result as inconclusive.

## Audit your webhook

Use a Paystack test secret key. Live keys are rejected before a request is created.

```bash
export PAYSTACK_SECRET_KEY=sk_test_…

npm run check -- \
  --webhook-url=https://your-app.example/webhooks/paystack
```

To prove replay safety, add a test-state control endpoint:

```bash
npm run check -- \
  --webhook-url=https://your-app.example/webhooks/paystack \
  --state-url=https://your-app.example/test/paystack-state
```

The endpoint is a test-only control with two operations:

- `GET` returns a state snapshot;
- `DELETE` resets the fixture and returns a successful `2xx` response.

Example snapshot:

```json
{
  "credits": 1,
  "balance": 50
}
```

The checker reads the state, resets it, reads a baseline, delivers the event twice,
and reads the final state. It proves replay safety only when both deliveries return
`2xx` and the measured `credits` delta is exactly one. A failed reset or missing
baseline produces an inconclusive result. Expose this control only in a test environment.

## Paystack API traffic

With a test key, one run makes these requests:

| Request | Purpose |
|---|---|
| `GET /bank` | Validate the key and API connection. |
| `POST /transaction/initialize` | Create an unpaid ₦50 test transaction. |
| `GET /transaction/verify/:reference` | Read the transaction status and amount. |
| `POST /customer` | Create a test customer. |
| `POST /dedicated_account` | Exercise the dedicated account path. |
| `POST /transferrecipient` | Exercise the recipient creation path. |
| `POST /refund` | Observe the rejection returned for the unpaid transaction. |

No payment is completed and no transfer is initiated.

## HTTP API

Run an audit with `POST /api/run`:

```bash
curl -s http://localhost:3000/api/run \
  -H 'Content-Type: application/json' \
  -d '{
    "secretKey": "sk_test_…",
    "webhookUrl": "https://your-app.example/webhooks/paystack",
    "stateUrl": "https://your-app.example/test/paystack-state"
  }'
```

Request fields:

| Field | Required | Description |
|---|---:|---|
| `secretKey` | Recommended | Paystack test secret key. Runs the API lifecycle and signs webhook probes. |
| `webhookUrl` | No | Webhook endpoint to audit. |
| `stateUrl` | No | Test-state control (`GET` snapshot, `DELETE` reset) used to prove replay safety. |
| `demoTarget` | No | `"broken"` for the documentation-derived reference or `"fixed"` for the corrected implementation. |

At least one of `secretKey`, `webhookUrl`, or `demoTarget` is required.

## Included reference implementations

The built-in handlers pair a real Paystack test lifecycle with two webhook
implementations. Export a test key before running either one:

```bash
export PAYSTACK_SECRET_KEY=sk_test_…

# Documentation-derived implementation
curl -s http://localhost:3000/api/run \
  -H 'Content-Type: application/json' \
  -d "{\"demoTarget\":\"broken\",\"secretKey\":\"$PAYSTACK_SECRET_KEY\"}" | jq '.summary'

# Corrected implementation
curl -s http://localhost:3000/api/run \
  -H 'Content-Type: application/json' \
  -d "{\"demoTarget\":\"fixed\",\"secretKey\":\"$PAYSTACK_SECRET_KEY\"}" | jq '.summary'
```

Each run creates and verifies an unpaid Paystack test transaction, then audits an
isolated ledger. The reference implementation follows the published signature pattern
and minimal happy-path defaults. The corrected implementation demonstrates the expected
raw-body and replay controls.

A hosted deployment can provide the reference key without exposing it to the browser:

```bash
PAYSTACK_DEMO_TEST_KEY=sk_test_…
```

This server-side key is used only for the built-in references. Custom webhook audits always
use the key supplied by the developer.

## Safety

- Keys beginning with `sk_live_` are rejected.
- Secret keys are removed from reports and logs.
- Production startup does not load local environment files.
- Hosted runs resolve and validate target addresses before connecting.
- Hosted custom targets must use HTTPS.
- A hosted state URL must share the webhook URL's origin.
- Redirects are not followed.
- Concurrent HTTP audits are capped and excess work returns `429`.
- Each socket address is limited to ten audits per minute.
- Request bodies and target URLs have size limits.

For local browser convenience, `npm run dev` may load a gitignored `.env.local` file:

```bash
PAYSTACK_PREFILL_TEST_KEY=sk_test_…
```

The prefill endpoint works only in local mode and only for loopback requests.
Secret keys stay in page memory and are not written to browser storage.

Private and loopback targets remain blocked unless `ALLOW_PRIVATE_TARGETS=1` is set.
The included references and public HTTPS targets work without this setting.

## Commands

```bash
npm run dev                  # Local web server with private targets enabled
npm start                    # Hosted security posture
npm run check -- --webhook-url=…
npm run target:broken        # Documentation-derived reference on port 4001
npm run target:fixed         # Corrected implementation on port 4002
npm test
npm run typecheck
```

The CLI exits with code `1` when a check fails or a required precondition blocks the
audit. This makes it suitable for CI.

See [SETUP.md](./SETUP.md) for Paystack test-account setup.

## Limitations

- Server-side verification is inferred from timing and requires code review for certainty.
- Replay safety cannot be proven without the test-state control described above.
- The checker currently uses a hand-written `charge.success` fixture.
- Repository, payout, reconciliation, and monitoring controls are not inspected by the webhook audit.
