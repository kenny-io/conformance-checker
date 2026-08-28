import { test } from "node:test";
import assert from "node:assert/strict";
import { latencyCheck, serverSideVerifyCheck } from "./checks.ts";
import type { Delivery } from "./probe.ts";

const failed: Delivery[] = [{
  label: "failed delivery",
  rawBody: "{}",
  signature: null,
  status: 0,
  ms: 10_000,
  responseSnippet: "",
  transportError: "connection reset",
}];

test("transport failures never become green latency verdicts", () => {
  for (const result of [latencyCheck(failed), serverSideVerifyCheck(failed)]) {
    assert.equal(result.status, "unknown");
    assert.equal(result.confidence, "inconclusive");
  }
});

test("a fast rejected delivery is not a successful acknowledgement", () => {
  const rejected: Delivery[] = [{ ...failed[0]!, status: 401, ms: 3, transportError: undefined }];
  const result = latencyCheck(rejected);
  assert.equal(result.status, "unknown");
  assert.equal(result.confidence, "inconclusive");
});

test("the latency failure threshold is reachable before delivery timeout", () => {
  const accepted: Delivery[] = [{ ...failed[0]!, status: 200, ms: 8_500, transportError: undefined }];
  assert.equal(latencyCheck(accepted).status, "fail");
});
