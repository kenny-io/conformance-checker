import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import { replayCheck, signatureChecks, type ProbeContext } from "./checks.ts";
import { signPayload } from "./paystack.ts";
import { run } from "./runner.ts";

const SECRET = "sk_test_probe_foundations_000000000000";

async function listen(app: express.Express) {
  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  return {
    port: (server.address() as any).port as number,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const context = (port: number, stateUrl?: string): ProbeContext => ({
  webhookUrl: `http://127.0.0.1:${port}/webhook`,
  stateUrl,
  secretKey: SECRET,
  reference: "foundation_test",
  amountKobo: 5000,
  email: "checker@example.com",
  allowPrivateTargets: true,
});

test("signature and raw-body probes each change one variable", async () => {
  const app = express();
  const received: Array<{ raw: string; signature: string }> = [];
  app.post("/webhook", express.text({ type: "application/json" }), (req, res) => {
    const raw = String(req.body);
    const signature = String(req.headers["x-paystack-signature"] ?? "");
    received.push({ raw, signature });
    res.sendStatus(signature === signPayload(raw, SECRET) ? 200 : 401);
  });
  const target = await listen(app);

  try {
    const result = await signatureChecks(context(target.port));
    assert.ok("checks" in result);
    assert.equal(received.length, 4);

    assert.equal(received[0]!.raw, received[1]!.raw, "signature pair must use identical bytes");
    assert.notEqual(received[0]!.signature, received[1]!.signature, "only the signature should change");

    assert.notEqual(received[2]!.raw, received[3]!.raw, "body encodings should use different bytes");
    assert.deepEqual(JSON.parse(received[2]!.raw), JSON.parse(received[3]!.raw));
    assert.notEqual(
      JSON.parse(received[0]!.raw).data.reference,
      JSON.parse(received[2]!.raw).data.reference,
      "check families must use separate references",
    );
  } finally {
    await target.close();
  }
});

test("replay does not pass when both deliveries are rejected", async () => {
  const app = express();
  app.post("/webhook", (_req, res) => res.sendStatus(401));
  app.get("/state", (_req, res) => res.json({ credits: 0, balance: 0 }));
  app.delete("/state", (_req, res) => res.json({ ok: true }));
  const target = await listen(app);

  try {
    const result = await replayCheck(context(target.port, `http://127.0.0.1:${target.port}/state`));
    assert.equal(result.status, "unknown");
    assert.equal(result.confidence, "inconclusive");
  } finally {
    await target.close();
  }
});

test("replay compares a before-and-after delta instead of absolute state", async () => {
  const app = express();
  let credits = 5;
  const seen = new Set<string>();
  app.post("/webhook", express.json(), (req, res) => {
    const reference = req.body?.data?.reference;
    if (!seen.has(reference)) {
      seen.add(reference);
      credits++;
    }
    res.json({ ok: true });
  });
  app.get("/state", (_req, res) => res.json({ credits, balance: credits * 50 }));
  app.delete("/state", (_req, res) => res.json({ ok: true }));
  const target = await listen(app);

  try {
    const result = await replayCheck(context(target.port, `http://127.0.0.1:${target.port}/state`));
    assert.equal(result.status, "pass");
    assert.match(result.evidence.join("\n"), /credits \+1/);
  } finally {
    await target.close();
  }
});

test("replay stops when the test-state reset is rejected", async () => {
  const app = express();
  let deliveries = 0;
  app.post("/webhook", (_req, res) => { deliveries++; res.json({ ok: true }); });
  app.get("/state", (_req, res) => res.json({ credits: 0, balance: 0 }));
  app.delete("/state", (_req, res) => res.sendStatus(500));
  const target = await listen(app);

  try {
    const result = await replayCheck(context(target.port, `http://127.0.0.1:${target.port}/state`));
    assert.equal(result.status, "unknown");
    assert.equal(deliveries, 0);
  } finally {
    await target.close();
  }
});

test("missing Paystack responses produce inconclusive observations", async () => {
  const unavailable = { ok: false, status: 0, body: { _transportError: "offline" } };
  let callsAfterConnectivityFailure = 0;
  const fakeClient = {
    calls: [],
    listBanks: async () => unavailable,
    initializeTransaction: async () => { callsAfterConnectivityFailure++; return unavailable; },
    verifyTransaction: async () => { callsAfterConnectivityFailure++; return unavailable; },
    createCustomer: async () => { callsAfterConnectivityFailure++; return unavailable; },
    createDedicatedAccount: async () => { callsAfterConnectivityFailure++; return unavailable; },
    createTransferRecipient: async () => { callsAfterConnectivityFailure++; return unavailable; },
    refund: async () => { callsAfterConnectivityFailure++; return unavailable; },
  } as any;

  const report = await run({
    secretKey: "sk_test_lifecycle_foundations_000000000",
    paystackClientFactory: () => fakeClient,
  });

  for (const id of ["abandoned-terminal", "kobo-naira", "refund-ambiguity"]) {
    const result = report.checks.find((check) => check.id === id);
    assert.equal(result?.status, "unknown");
    assert.equal(result?.confidence, "inconclusive");
  }
  assert.equal(callsAfterConnectivityFailure, 0);
});

test("a returned refund reason code is not reported as missing", async () => {
  const fakeClient = {
    calls: [],
    listBanks: async () => ({ ok: true, status: 200, body: { status: true } }),
    initializeTransaction: async () => ({ ok: true, status: 200, body: { data: {} } }),
    verifyTransaction: async () => ({
      ok: true,
      status: 200,
      body: { data: { status: "abandoned", amount: 5000 } },
    }),
    createCustomer: async () => ({ ok: false, status: 400, body: {} }),
    createDedicatedAccount: async () => ({ ok: false, status: 400, body: {} }),
    createTransferRecipient: async () => ({ ok: true, status: 201, body: {} }),
    refund: async () => ({
      ok: false,
      status: 400,
      body: { message: "This transaction failed", code: "transaction_failed" },
    }),
  } as any;

  const report = await run({
    secretKey: "sk_test_lifecycle_foundations_000000000",
    paystackClientFactory: () => fakeClient,
  });
  const refund = report.checks.find((check) => check.id === "refund-ambiguity");

  assert.equal(refund?.title, "Refund reason code observed");
  assert.match(refund?.evidence.join("\n") ?? "", /transaction_failed/);
});
