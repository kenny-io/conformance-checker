import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createApp } from "./app.ts";

test("concurrent hosted demos are isolated and excess work is rejected", async () => {
  const app = createApp({ allowPrivateTargets: false, allowKeylessSamples: true });
  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const port = (server.address() as any).port;

  try {
    const requests = Array.from({ length: 12 }, () =>
      fetch(`http://127.0.0.1:${port}/api/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ demoTarget: "fixed" }),
      }).then(async (response) => ({ status: response.status, body: await response.json() as any })),
    );
    const results = await Promise.all(requests);
    const completed = results.filter((result) => result.status === 200);
    const throttled = results.filter((result) => result.status === 429);

    assert.ok(completed.length >= 1 && completed.length <= 2);
    assert.ok(throttled.length >= 10);
    for (const result of completed) {
      assert.deepEqual(result.body.summary, { pass: 4, fail: 0, warn: 1, unknown: 0 });
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
