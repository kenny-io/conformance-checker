/** Precondition regression tests. */
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import { mountFixed, mountState, newLedger } from "./targets/handlers.ts";
import { run } from "./runner.ts";

async function bootFixed(): Promise<{ port: number; close: () => Promise<void> }> {
  const app = express();
  const ledger = newLedger();
  mountFixed(app, "", ledger);
  mountState(app, "", ledger, () => {
    Object.assign(ledger, newLedger());
    ledger.seenReferences.length = 0;
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { port: (server.address() as any).port, close: () => new Promise((r) => server.close(() => r())) };
}

// Valid format, wrong signing secret.
const WRONG_KEY = "sk_test_this_is_not_the_targets_secret_0000";
const fakeClientFactory = () => ({
  calls: [],
  listBanks: async () => ({ ok: true, status: 200, body: {} }),
  initializeTransaction: async () => ({ ok: true, status: 200, body: { data: {} } }),
  verifyTransaction: async () => ({ ok: true, status: 200, body: { data: { status: "abandoned", amount: 5000 } } }),
  createCustomer: async () => ({ ok: true, status: 200, body: {} }),
  createDedicatedAccount: async () => ({ ok: true, status: 200, body: {} }),
  createTransferRecipient: async () => ({ ok: true, status: 201, body: {} }),
  refund: async () => ({ ok: false, status: 400, body: { message: "This transaction failed" } }),
}) as any;

test("a mismatched signing secret blocks the run instead of passing it", async () => {
  const t = await bootFixed();
  try {
    // Random ports use the custom endpoint path.
    const report = await run({
      secretKey: WRONG_KEY,
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
      allowPrivateTargets: true,
      paystackClientFactory: fakeClientFactory,
    });

    assert.equal(report.blocked, true, "the run must be marked blocked");

    // API advisories may remain, but probe verdicts must not.
    const gate = report.checks.find((c) => c.id === "precondition-signing-secret");
    assert.ok(gate, "the run must say why it stopped");
    assert.equal(gate!.confidence, "inconclusive");
    assert.ok(
      report.checks.every((c) => c.confidence === "advisory" || c.id === "precondition-signing-secret"),
      "no Phase 2 conformance verdict may be emitted alongside the block",
    );
  } finally {
    await t.close();
  }
});

test("a blocked run reports no passes — the regression that started this", async () => {
  const t = await bootFixed();
  try {
    const report = await run({
      secretKey: WRONG_KEY,
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
      allowPrivateTargets: true,
      paystackClientFactory: fakeClientFactory,
    });

    // A blocked run must not contain passes.
    assert.equal(report.summary.pass, 0, "a blocked run must never report a pass");
    assert.ok(
      !report.checks.some((c) => c.id === "replay-idempotency"),
      "the replay check must not run — 'credited 0 times' would be a false pass",
    );
    assert.ok(
      !report.checks.some((c) => c.id === "signature-verification"),
      "signature verification must not claim a pass off a blanket rejection",
    );
  } finally {
    await t.close();
  }
});

test("the correct secret still produces a full verdict", async () => {
  const t = await bootFixed();
  try {
    // No key uses the matching demo secret.
    const report = await run({
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
      allowPrivateTargets: true,
    });

    assert.ok(!report.blocked, "a matched secret must not be blocked");
    assert.ok(report.summary.pass > 0, "and must produce real verdicts");
  } finally {
    await t.close();
  }
});

test("the bundled demo uses the supplied test key", async () => {
  const app = express();
  const ledger = newLedger();
  mountFixed(app, "/demo/fixed", ledger, WRONG_KEY);
  mountState(app, "/demo/fixed", ledger, () => {
    Object.assign(ledger, newLedger());
    ledger.seenReferences.length = 0;
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as any).port;

  try {
    const report = await run({
      secretKey: WRONG_KEY,
      webhookUrl: `http://localhost:${port}/demo/fixed/webhook`,
      stateUrl: `http://localhost:${port}/demo/fixed/__state`,
      allowPrivateTargets: true,
      demoTarget: true,
      paystackClientFactory: fakeClientFactory,
    });

    assert.ok(!report.blocked, "the sample must accept probes signed with the supplied key");
    assert.equal(report.lifecycle.ran, true, "the supplied key must run the Paystack lifecycle");
    assert.equal(
      report.checks.find((c) => c.id === "raw-body-hmac")?.status,
      "pass",
      "the fixed demo must still demonstrate correct raw-body verification",
    );
  } finally {
    await new Promise((r) => server.close(() => r(undefined)));
  }
});
