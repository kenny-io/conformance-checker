# Paystack Integration Conformance Checker

**A linter for the money lifecycle.** Point it at your webhook URL and it drives real
Paystack test-mode traffic to find the class of bug that only surfaces in production —
the ones where the payment succeeds, your endpoint returns `200`, and the customer's
order still never moves.

Built for the Stage 2 Developer Experience assessment. The companion assessment is in
[`../assessment-report.md`](../assessment-report.md).

```
  PASS  Signature verification                    (proven)
  FAIL  HMAC computed over the raw body           (proven)
  FAIL  Idempotency on replayed events            (proven)
  PASS  Acknowledges promptly                     (proven)
  WARN  Confirms the charge with Paystack         (inferred)
```

---

## The 30-second demo

```bash
npm install
npm run dev        # → http://localhost:3000
```

Open it and click **Try the broken demo target**, then **Try the fixed one**. Red board,
green board. No Paystack account needed for this part.

Each button fills in the webhook URL of a demo target this server hosts in-process and
runs the full check battery against it — `/demo/broken/webhook` and `/demo/fixed/webhook`,
each with a `/__state` ledger endpoint so the replay check can prove a real double credit.

> Use `npm run dev` (or `npm run demo`) locally rather than `npm start`. The demo targets
> live on `localhost`, and `npm start` — what a deployed instance runs — refuses private
> and loopback addresses. See [Safety](#safety).

The broken target is not a strawman. Its signature check is copied **verbatim** from the
example on [paystack.com/docs/payments/webhooks](https://paystack.com/docs/payments/webhooks/),
`==` comparison included. It is what following the documentation produces.

### Headless

Same thing over HTTP — useful in CI, or if you would rather read JSON than a page:

```bash
# broken → 2 pass, 2 fail, 1 warn
curl -s -X POST localhost:3000/api/run -H 'Content-Type: application/json' \
  -d '{"webhookUrl":"http://localhost:3000/demo/broken/webhook",
       "stateUrl":"http://localhost:3000/demo/broken/__state"}' | jq '.summary'

# fixed → 4 pass, 0 fail, 1 warn
curl -s -X POST localhost:3000/api/run -H 'Content-Type: application/json' \
  -d '{"webhookUrl":"http://localhost:3000/demo/fixed/webhook",
       "stateUrl":"http://localhost:3000/demo/fixed/__state"}' | jq '.summary'
```

Or via the CLI, against a standalone target:

```bash
npm run target:broken                                        # :4001
npm run check -- --webhook-url=http://localhost:4001/webhook \
                 --state-url=http://localhost:4001/__state
```

`/api/run` takes `{ secretKey?, webhookUrl?, stateUrl? }` — at least one of `secretKey`
or `webhookUrl` is required. There is no `demo` shortcut; the demo buttons just post the
URLs above.

---

## Why this gap, and not the other four

The assessment ranked five gaps in Paystack's developer experience. Four of them are
things **Paystack should fix internally** and need no build from me:

1. `npm dist-tag add @paystack/paystack-sdk@1.2.0 latest` — one command, fixes a
   four-year-stale default install
2. Correct the webhook signature example — one code block
3. Document idempotency and the async status model — one page
4. **Publish a webhook contract** — the OpenAPI spec has 125 paths and **zero** webhook
   events. No `webhooks:`, no `callbacks:`, no `charge.success`, not even
   `x-paystack-signature`
5. Adopt or archive the CLI

**#4 is the foundational gap** — it is why nobody can generate types for events, mock a
webhook, or test a handler before production does it for them. So the build targets #4.

But a published schema on its own is inert. What makes a contract *useful* is something
that holds an integration against it and says where it deviates. That is this tool.

The test battery is not hypothetical. **Every check is a bug my own production
integration shipped**, with the commit cited in the output. If a platform's most careful
users take six months to find these, the platform should be handing them over in five
minutes.

---

## What it actually does

### Phase 1 — real calls to `api.paystack.co`

With a test key, it exercises seven endpoints and prints the trace:

| Call | Why it is in the run |
|---|---|
| `GET /bank` | confirms the key works |
| `POST /transaction/initialize` | the real transaction whose reference the probes use |
| `GET /transaction/verify/:ref` | reads back the **actual** status of an unpaid transaction |
| `POST /customer` + `POST /dedicated_account` | bank-transfer collection path |
| `POST /transferrecipient` | payouts path |
| `POST /refund` | attempted against an unpaid transaction; the rejection text *is* the finding |

Three checks read real responses rather than assuming anything. Confirmed against a real
test account: `/transaction/verify` on an initialised-but-unpaid transaction returns
`"abandoned"`, and `/refund` against it returns the prose message `"This transaction
failed"` — no machine-readable code. These are observations, not assumptions: `abandoned-terminal`
reports whatever status verify actually returned, `kobo-naira` shows the real numbers
that went out and came back, and `refund-ambiguity` quotes the real rejection message.

### Phase 2 — crafted deliveries at your endpoint

Seven signed POSTs, each carrying its own reference so the probes stay independent.

---

## The headline check: which bytes did you hash?

Three deliveries produce a truth table that separates the three implementations
developers actually ship:

| invalid signature | valid sig, pretty-printed body | verdict |
|---|---|---|
| rejected | **accepted** | ✅ raw-body verification — correct |
| rejected | **rejected** | ⚠️ `JSON.stringify(req.body)` — the documented example |
| accepted | accepted | ❌ no verification at all |
| accepted | rejected | ❓ incoherent, flagged for a human |

The middle row is the one that matters. A correctly-signed event gets rejected *purely
because its bytes were formatted differently* — which means the implementation hashes a
re-serialisation of the parsed body, and only works while every payload survives a JSON
round-trip byte-for-byte.

### What the whitespace probe proves — and what it doesn't

Whitespace is a **deliberately amplified** version of the real defect. Paystack sends
compact JSON, so `JSON.stringify(req.body)` appears to work — right up until a payload
drifts from its re-serialisation for subtler reasons: numeric normalisation (`1.0` → `1`),
`\uXXXX` escapes re-emitted as literal characters, or key reordering when a key is
integer-like.

So the probe proves **the implementation depends on byte-identical re-serialisation**. It
does not claim that dependency is currently being violated in your production traffic.
That distinction is real and the tool states it rather than overselling.

It is also why this bug is so expensive: it passes every test you write, then breaks on
one customer's payload, silently, and Paystack gives up retrying after 72 hours.

---

## Honest verdicts

This tool probes an endpoint it does not control. It sees status codes, latency, and how
responses differ across crafted payloads. **It cannot see your database, so it cannot see
a double credit.**

Most webhook testers paper over that and report everything pass/fail. For a money bug, a
confident wrong answer is worse than silence. So every check declares its evidence:

| | meaning |
|---|---|
| **proven** | direct observation is conclusive; alternatives excluded |
| **inferred** | strong signal, with the alternative explanations printed alongside |
| **inconclusive** | not decidable from outside — here is how to find out instead |
| **advisory** | not a test of your code: real API data showing a trap |

Two consequences worth seeing:

- **The replay check refuses to guess.** Against a black-box URL it returns
  *inconclusive*, because an idempotent handler and a double-crediting one are
  indistinguishable from outside. Expose a read-only state endpoint and pass
  `--state-url`, and it upgrades to *proven* — that is how the demo shows a real double
  credit. There is a test asserting it stays silent without one.
- **Even the fixed demo target does not get a clean board.** It still warns on
  *"Confirms the charge with Paystack"*, because it genuinely does not call
  `/transaction/verify` — it has no API key. The tool declining to rubber-stamp its own
  demo is the behaviour I want.

---

## The checks, and where each one came from

| Check | Confidence | Production origin |
|---|---|---|
| Signature verification | proven | `51ad32e` |
| **HMAC over the raw body** | **proven** | `51ad32e` — bank-transfer orders stuck in "confirming" **forever**; every event 401'd until Paystack stopped retrying |
| Idempotency on replay | proven¹ / inconclusive | `claimWalletTransaction` — atomic claim so a webhook racing verify cannot double-credit |
| Acknowledges promptly | proven | Paystack documents a 30s timeout |
| Confirms with Paystack | inferred | never trust the webhook body |
| Non-terminal statuses | advisory | `f4914ae` — good transactions marked FAILED; needed a `definitiveFailure` flag and a 30-min window |
| Amounts are in kobo | advisory | `437bcb8` — a `/100` leaked into rider-facing text; a ₦3,700 payout displayed as ₦37 |
| Refund ambiguity | advisory | string-matching `"already"` / `"revers"` / `"duplicate"` to avoid double refunds |

¹ proven when `--state-url` is supplied.

### The reference implementation

The "fixed" target is not invented — it is [Peekup](https://usepeekup.com)'s webhook
handler, reduced. That integration calls 12 Paystack endpoints in production and arrived
at these patterns by shipping the bugs first:

- **`server/index.ts`** — `express.json({ verify: (req, _res, buf) => { req.rawBody = buf } })`
- **`server/lib/payments.ts`** — HMAC-SHA512 over the raw body, compared with
  `crypto.timingSafeEqual`
- **`server/routes.ts`** — `claimWalletTransaction()` claims a PENDING row before any
  balance moves
- **`PaymentVerifyResponse.definitiveFailure`** — the flag that stops a non-terminal
  status being treated as death

---

## Safety

This tool initialises real transactions, so the guards are in code, not in prose:

- **Live keys are refused** before a single request is built. `sk_live_` throws
  `LiveKeyRefused`. There is a test for it.
- **No `.env` inheritance from parent directories.** This repo sits next to a production
  codebase whose `.env` holds live keys; silently picking those up is exactly the
  accident the guard exists to prevent.
- **Keys are redacted** from every trace before it reaches a log or a browser.
- **SSRF gate**: private, loopback, link-local (`169.254.169.254` — cloud metadata),
  CGNAT and IPv6 ULA targets are refused, and redirects are never followed. The gate is
  **configuration, not inference**: it opens only when `ALLOW_PRIVATE_TARGETS=1` is set,
  which `npm run dev` does and `railway.json` deliberately does not.

  An earlier revision decided this per-request from `req.ip`. With `trust proxy` enabled
  that value is read out of `X-Forwarded-For`, so `X-Forwarded-For: 127.0.0.1` made a
  remote caller look local and skipped the check entirely — a one-header SSRF into the
  deployment's own network. `trust proxy` is now unset, `req.ip` is out of the security
  path, and `src/ssrf.test.ts` asserts the spoof does not work.
- **No money moves.** Transactions are initialised and left unpaid; no transfer is ever
  initiated.

---

## Running it

```bash
npm install
npm run dev                  # web UI on :3000, localhost targets permitted
npm start                    # web UI, production posture (refuses private targets)
npm run check -- --webhook-url=…   # CLI
npm test                     # 12 tests: truth table + SSRF gate + precondition gate
npm run typecheck
```

With a test key — see [SETUP.md](./SETUP.md) for creating a sandbox business:

```bash
npm run check -- --secret-key=sk_test_… --webhook-url=https://your-app.com/webhooks/paystack
# or: export PAYSTACK_SECRET_KEY=sk_test_…
```

Exit code is `1` if any check fails **or if the run was blocked**, so it drops into CI
as-is. Unknown flags are a hard error rather than a silent no-op — a flag that quietly
downgrades a run is the same silent-failure shape this tool exists to catch.

### When the run stops with NO VERDICT

If a correctly-signed event is rejected, the payload never reached your handler, so
nothing downstream can be measured. The run stops there and reports one thing: why.

This matters more than it looks. Without that gate the remaining checks report a false
result and **most of them report green** — "signature verification" passes because the
mis-signed event was rejected (so was the valid one), and the replay check reads
"credited 0 times" as correct deduplication when nothing was ever processed. A clean
board for an endpoint that was never reached is the worst output this tool could
produce, and it is exactly the silent-green failure the whole project is about.

The usual cause is that the key you supplied is not the key your endpoint verifies
with — a different environment, a rotated secret, or a typo.

### Deploying

`railway.json` + `nixpacks.toml` are included. Railway is the right target here: this is
a long-running Express server that makes **outbound** calls to arbitrary URLs and hosts
its own demo targets in-process, so it wants a persistent process rather than a
serverless function with an execution ceiling. Render or Fly work identically. Vercel and
Netlify would need the demo targets split out.

```bash
railway up      # or: connect the repo in the Railway dashboard
```

No environment variables are required to deploy — the key is supplied per-run by the
user, never stored server-side.

---

## What I'd do next

1. **Generate the missing contract.** The tool currently hand-writes its
   `charge.success` fixture. The real prize is publishing a webhook schema — every event,
   every field — and generating both the fixtures and the developer's types from it. That
   turns this from a linter into the reference implementation of the spec I argued for.
2. **Close the observability gap properly.** The replay check goes inconclusive against
   black-box URLs. A tiny drop-in middleware (`@paystack/conformance-probe`) that exposes
   a signed, read-only state endpoint in non-production would make every ledger-visible
   check provable without asking anyone to hand over database access.
3. **More events.** `transfer.success` / `transfer.failed` / `refund.processed` have
   their own reconciliation traps — a reversed transfer that never re-credits is the
   payout-side equivalent of the double credit.
4. **Ship it as the docs' "test your integration" button.** The highest-value home for
   this is not a standalone site. It is a step in the Paystack webhook documentation,
   immediately after the code sample it is designed to catch.
