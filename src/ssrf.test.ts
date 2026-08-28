/** SSRF gate regression tests. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { assertHostedTargetPolicy, createApp, isPrivateTarget } from "./app.ts";
import { assertSafeTarget, isPrivateAddress } from "./safe-http.ts";

async function boot(
  allowPrivateTargets: boolean,
  prefillTestKey?: string,
  allowKeylessSamples = true,
  paystackClientFactory?: any,
  demoTestKey?: string,
) {
  const app = createApp({
    allowPrivateTargets,
    allowKeylessSamples,
    prefillTestKey,
    paystackClientFactory,
    demoTestKey,
  });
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
    getLocalConfig: () => fetch(`http://localhost:${port}/api/local-config`),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const fakePaystackClient = () => ({
  calls: [],
  listBanks: async () => ({ ok: true, status: 200, body: {} }),
  initializeTransaction: async () => ({ ok: true, status: 200, body: { data: {} } }),
  verifyTransaction: async () => ({ ok: true, status: 200, body: { data: { status: "abandoned", amount: 5000 } } }),
  createCustomer: async () => ({ ok: true, status: 200, body: {} }),
  createDedicatedAccount: async () => ({ ok: true, status: 200, body: {} }),
  createTransferRecipient: async () => ({ ok: true, status: 201, body: {} }),
  refund: async () => ({ ok: false, status: 400, body: { message: "This transaction failed" } }),
}) as any;

test("reviewer-facing samples require a test key and run the API lifecycle", async () => {
  const t = await boot(false, undefined, false, fakePaystackClient);
  try {
    const missing = await t.post({ demoTarget: "fixed" });
    assert.equal(missing.status, 400);
    assert.match((await missing.json() as any).error, /test key/);

    const supplied = await t.post({
      demoTarget: "fixed",
      secretKey: "sk_test_reviewer_fixture_000000000000",
    });
    assert.equal(supplied.status, 200);
    const report = await supplied.json() as any;
    assert.equal(report.lifecycle.ran, true);
    assert.equal(report.checks.find((check: any) => check.id === "raw-body-hmac")?.status, "pass");
  } finally {
    await t.close();
  }
});

test("a server-held demo key runs the sample without reaching the browser", async () => {
  const t = await boot(
    false,
    undefined,
    false,
    fakePaystackClient,
    "sk_test_server_held_fixture_00000000000",
  );
  try {
    const response = await t.post({ demoTarget: "broken" });
    assert.equal(response.status, 200);
    const report = await response.json() as any;
    assert.equal(report.lifecycle.ran, true);
    assert.equal(report.checks.find((check: any) => check.id === "raw-body-hmac")?.status, "fail");
    assert.doesNotMatch(JSON.stringify(report), /server_held_fixture/);
  } finally {
    await t.close();
  }
});

test("hosted custom targets require HTTPS and same-origin state controls", () => {
  assert.doesNotThrow(() => assertHostedTargetPolicy(
    "https://hooks.example.com/paystack",
    "https://hooks.example.com/test-state",
  ));
  assert.throws(() => assertHostedTargetPolicy("http://hooks.example.com/paystack"), /HTTPS/);
  assert.throws(
    () => assertHostedTargetPolicy(
      "https://hooks.example.com/paystack",
      "https://other.example.com/test-state",
    ),
    /same origin/,
  );
});

test("hosted responses include baseline browser security headers", async () => {
  const t = await boot(false);
  try {
    const sample = await t.post({ demoTarget: "fixed" });
    assert.equal(sample.status, 200);
    assert.equal(sample.headers.get("cache-control"), "no-store");
    assert.equal(sample.headers.get("x-content-type-options"), "nosniff");
    assert.equal(sample.headers.get("x-frame-options"), "DENY");
    assert.match(sample.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  } finally {
    await t.close();
  }
});

test("client rate limits use the socket address, not forwarding headers", async () => {
  const t = await boot(false);
  try {
    for (let index = 0; index < 10; index++) {
      const response = await t.post({ demoTarget: "fixed" }, { "X-Forwarded-For": `203.0.113.${index}` });
      assert.equal(response.status, 200);
    }
    const limited = await t.post({ demoTarget: "fixed" }, { "X-Forwarded-For": "8.8.8.8" });
    assert.equal(limited.status, 429);
    assert.match((await limited.json() as any).error, /Too many audits/);
  } finally {
    await t.close();
  }
});

test("local key prefill is available only in explicitly local mode", async () => {
  const local = await boot(true, "sk_test_local_fixture_only_000000000000");
  const production = await boot(false, "sk_test_must_never_be_exposed_0000000");
  try {
    const localResponse = await local.getLocalConfig();
    assert.equal(localResponse.status, 200);
    assert.equal((await localResponse.json() as any).secretKey, "sk_test_local_fixture_only_000000000000");
    assert.equal(localResponse.headers.get("cache-control"), "no-store");

    const productionResponse = await production.getLocalConfig();
    assert.equal(productionResponse.status, 404);
  } finally {
    await local.close();
    await production.close();
  }
});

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
    // The probe can fail after the configured gate allows it.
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
    "http://127.1/x",
    "http://2130706433/x",
    "http://0x7f000001/x",
    "http://[::1]/x",
    "http://[::ffff:127.0.0.1]/x",
    "http://[::ffff:7f00:1]/x",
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
    "https://my-app.up.railway.app/webhooks/paystack",
    "http://172.32.0.1/x", // just outside 172.16/12
    "http://11.0.0.1/x",
  ]) {
    assert.equal(isPrivateTarget(ok), false, `${ok} should be allowed`);
  }
});

test("the authoritative gate resolves hostnames and blocks mapped IPv6", async () => {
  await assert.rejects(() => assertSafeTarget("http://localhost:3000/x"), /private|loopback|link-local/);
  await assert.rejects(() => assertSafeTarget("http://[::ffff:127.0.0.1]/x"), /private|loopback|link-local/);
  assert.equal(isPrivateAddress("::ffff:169.254.169.254"), true);
});

test("production posture refuses the IPv4-mapped IPv6 bypass", async () => {
  const t = await boot(false);
  try {
    const res = await t.post({ webhookUrl: "http://[::ffff:127.0.0.1]:1/webhook" });
    assert.equal(res.status, 400);
    const body: any = await res.json();
    assert.match(body.error, /Refusing to probe/);
  } finally {
    await t.close();
  }
});
