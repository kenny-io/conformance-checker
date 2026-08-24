/**
 * The precondition gate.
 *
 * A mismatched signing secret makes every probe 401. Before this gate existed the
 * checker read that total rejection as SUCCESS — "signature verification" passed
 * because the mis-signed event was rejected (so was the valid one), and the replay
 * check read "credited 0 times" as correct deduplication when nothing had been
 * processed at all. A developer pointing this at staging with the wrong key got
 * `4 pass · 0 fail`: a clean bill of health for an endpoint it never reached.
 *
 * That is the one failure this tool must never have. These tests hold the line.
 *
 * Run: npm test
 */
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

// A syntactically valid test key that is NOT the one the target verifies with.
const WRONG_KEY = "sk_test_this_is_not_the_targets_secret_0000";

test("a mismatched signing secret blocks the run instead of passing it", async () => {
  const t = await bootFixed();
  try {
    // Port is random, so the demo-target auto-detection does not apply — this is
    // the real-developer path: their own endpoint, the wrong key.
    const report = await run({
      secretKey: WRONG_KEY,
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
    });

    assert.equal(report.blocked, true, "the run must be marked blocked");

    // Phase 1's advisories legitimately survive — they are real API observations and
    // owe nothing to the webhook probes. What must NOT survive is any Phase 2 verdict.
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
    });

    // The old behaviour was 4 pass / 0 fail here. A zero fail count must never be
    // readable as success, so assert the absence of passes directly.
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
    // The demo targets verify with DEMO_SECRET; supplying no key makes the checker
    // sign with it, which is the matched case. The gate must stay out of the way.
    const report = await run({
      webhookUrl: `http://localhost:${t.port}/webhook`,
      stateUrl: `http://localhost:${t.port}/__state`,
    });

    assert.ok(!report.blocked, "a matched secret must not be blocked");
    assert.ok(report.summary.pass > 0, "and must produce real verdicts");
  } finally {
    await t.close();
  }
});

test("the bundled demo targets survive a real key being supplied", async () => {
  // Regression: supplying a real sk_test_ key used to make the checker sign with it
  // while the demo targets still verified with DEMO_SECRET, so both demos returned an
  // identical, meaningless green board. Demo targets are now signed for explicitly.
  const app = express();
  const ledger = newLedger();
  mountFixed(app, "/demo/fixed", ledger);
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
      secretKey: WRONG_KEY, // stands in for "any key the user pasted"
      webhookUrl: `http://localhost:${port}/demo/fixed/webhook`,
      stateUrl: `http://localhost:${port}/demo/fixed/__state`,
    });

    assert.ok(!report.blocked, "a demo target must never block on the user's key");
    assert.equal(
      report.checks.find((c) => c.id === "raw-body-hmac")?.status,
      "pass",
      "the fixed demo must still demonstrate correct raw-body verification",
    );
  } finally {
    await new Promise((r) => server.close(() => r(undefined)));
  }
});
