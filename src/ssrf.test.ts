/**
 * Regression tests for the SSRF gate.
 *
 * The bug these exist to prevent: the gate used to decide "is this caller local?"
 * from `req.ip`, which — with `trust proxy` enabled, as it was — is read out of the
 * client-supplied `X-Forwarded-For` header. `X-Forwarded-For: 127.0.0.1` made a
 * remote attacker look local and skipped the private-address check entirely, so a
 * deployed instance would happily fetch 169.254.169.254 and hand back the cloud
 * metadata credentials.
 *
 * The gate is now configuration-only. These tests hold that line.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createApp, isPrivateTarget } from "./app.ts";

async function boot(allowPrivateTargets: boolean) {
  const app = createApp({ allowPrivateTargets });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as any).port;
  return {
    port,
    post: (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`http://localhost:${port}/api/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const METADATA = "http://169.254.169.254/latest/meta-data/";

test("a spoofed X-Forwarded-For does NOT bypass the private-target gate", async () => {
  const t = await boot(false);
  try {
    const cases: Record<string, string>[] = [
      { "X-Forwarded-For": "127.0.0.1" },
      { "X-Forwarded-For": "::1" },
      { "X-Forwarded-For": "127.0.0.1, 8.8.8.8" },
      { "X-Real-IP": "127.0.0.1" },
      { "X-Forwarded-For": "10.0.0.1" },
    ];
    for (const headers of cases) {
      const res = await t.post({ webhookUrl: METADATA }, headers);
      assert.equal(res.status, 400, `header ${JSON.stringify(headers)} must not bypass the gate`);
      const body: any = await res.json();
      assert.match(body.error, /Refusing to probe/);
    }
  } finally {
    await t.close();
  }
});

test("stateUrl is gated too, not just webhookUrl", async () => {
  const t = await boot(false);
  try {
    const res = await t.post(
      { webhookUrl: "https://example.com/webhook", stateUrl: METADATA },
      { "X-Forwarded-For": "127.0.0.1" },
    );
    assert.equal(res.status, 400);
    const body: any = await res.json();
    assert.match(body.error, /Refusing to probe/);
  } finally {
    await t.close();
  }
});

test("the gate opens only when configuration says so", async () => {
  const t = await boot(true);
  try {
    // Allowed through the gate — it then fails at the probe stage, which is fine:
    // what matters is that it got past the check rather than being refused by it.
    const res = await t.post({ webhookUrl: "http://127.0.0.1:1/webhook" });
    const body: any = await res.json();
    assert.equal(res.status, 200, "configured instances may probe loopback");
    assert.ok(body.checks?.length, "a report was produced");
  } finally {
    await t.close();
  }
});

test("isPrivateTarget covers the ranges that matter", () => {
  for (const bad of [
    "http://169.254.169.254/latest/meta-data/", // cloud metadata
    "http://localhost:3000/x",
    "http://127.0.0.1/x",
    "http://[::1]/x",
    "http://10.1.2.3/x",
    "http://192.168.1.1/x",
    "http://172.16.0.1/x",
    "http://172.31.255.255/x",
    "http://100.64.0.1/x", // CGNAT
    "http://0.0.0.0/x",
    "file:///etc/passwd",
    "gopher://evil/x",
    "not a url",
  ]) {
    assert.equal(isPrivateTarget(bad), true, `${bad} should be refused`);
  }

  for (const ok of [
    "https://api.example.com/webhook",
    "http://203.0.113.10/webhook",
    "https://my-app.up.railway.app/webhooks/paystack",
    "http://172.32.0.1/x", // just outside 172.16/12
    "http://11.0.0.1/x",
  ]) {
    assert.equal(isPrivateTarget(ok), false, `${ok} should be allowed`);
  }
});
