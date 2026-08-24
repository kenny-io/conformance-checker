/**
 * The truth table is the load-bearing logic of this tool, so it gets a test that
 * boots both demo targets for real and asserts the verdicts end to end.
 *
 * Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import { mountBroken, mountFixed, mountState, newLedger } from "./targets/handlers.ts";
import { run } from "./runner.ts";

async function boot(kind: "broken" | "fixed"): Promise<{ port: number; close: () => Promise<void> }> {
  const app = express();
  const ledger = newLedger();
  (kind === "broken" ? mountBroken : mountFixed)(app, "", ledger);
  mountState(app, "", ledger, () => {
    Object.assign(ledger, newLedger());
    ledger.seenReferences.length = 0;
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as any).port;
  return { port, close: () => new Promise((r) => server.close(() => r())) };
}

const verdict = (checks: any[], id: string) => checks.find((c) => c.id === id);

test("broken target: signature verified, but over the wrong bytes", async () => {
  const t = await boot("broken");
  try {
    const report = await run({
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
    });

    const sig = verdict(report.checks, "signature-verification");
    assert.equal(sig.status, "pass", "it does check a signature");

    const raw = verdict(report.checks, "raw-body-hmac");
    assert.equal(raw.status, "fail", "…but over a re-serialised body");
    assert.equal(raw.confidence, "proven");

    const replay = verdict(report.checks, "replay-idempotency");
    assert.equal(replay.status, "fail", "replay double-credits");
    assert.equal(replay.confidence, "proven", "state endpoint upgrades this to proven");
  } finally {
    await t.close();
  }
});

test("fixed target: passes every provable check", async () => {
  const t = await boot("fixed");
  try {
    const report = await run({
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
    });

    for (const id of ["signature-verification", "raw-body-hmac", "replay-idempotency", "ack-latency"]) {
      assert.equal(verdict(report.checks, id).status, "pass", `${id} should pass`);
    }
    assert.equal(report.summary.fail, 0);
  } finally {
    await t.close();
  }
});

test("replay check refuses to guess without state introspection", async () => {
  const t = await boot("broken");
  try {
    // No stateUrl — the double credit is real but invisible from outside.
    const report = await run({ webhookUrl: `http://localhost:${t.port}/webhook` });
    const replay = verdict(report.checks, "replay-idempotency");
    assert.equal(replay.confidence, "inconclusive");
    assert.equal(replay.status, "unknown", "must not report a money bug it cannot see");
  } finally {
    await t.close();
  }
});

test("live keys are refused before any request is built", async () => {
  await assert.rejects(
    () => run({ secretKey: "sk_live_abcdef1234567890", webhookUrl: "http://example.invalid" }),
    /LIVE key/,
  );
});
