/**
 * The verdict taxonomy.
 *
 * This tool probes a webhook endpoint it does not control. It can observe status
 * codes, latency, and how responses differ across crafted payloads — and nothing
 * else. It cannot see your database, so it cannot see a double credit.
 *
 * Most "webhook testers" paper over that and report everything as pass/fail. That
 * produces confident wrong answers, which for a money bug is worse than silence.
 * So every check declares how strong its evidence actually is, and a check that
 * cannot reach a verdict says so instead of guessing.
 */
export type Confidence =
  /** Direct observation is conclusive. The alternative explanations are excluded. */
  | "proven"
  /** A strong signal with named alternative explanations. Stated, not hidden. */
  | "inferred"
  /** Not decidable from outside. The report says how to find out instead. */
  | "inconclusive"
  /** Not a test of your code: real API data showing a trap you should know about. */
  | "advisory";

export type Status = "pass" | "fail" | "warn" | "unknown";

export interface CheckResult {
  id: string;
  title: string;
  /** One line: what a developer loses if they get this wrong. */
  stake: string;
  status: Status;
  confidence: Confidence;
  /** The finding, in plain language. */
  summary: string;
  /** What was actually observed — status codes, timings, bytes. Auditable. */
  evidence: string[];
  /** Only when confidence is "inferred": what else could explain this. */
  caveats?: string[];
  /** What to do about it. */
  remediation?: string;
  /** The Peekup commit that motivated this check. */
  peekup?: { commit: string; note: string };
}

export interface ApiCall {
  method: string;
  path: string;
  requestBody?: unknown;
  httpStatus: number;
  ok: boolean;
  /** Trimmed — enough to read the lifecycle, not enough to dump a secret. */
  responseBody: unknown;
  ms: number;
  /** Why this call is in the trace at all. */
  note: string;
}

export interface RunReport {
  startedAt: string;
  webhookUrl: string | null;
  /** Phase 1 — real calls against api.paystack.co with a test key. */
  lifecycle: {
    ran: boolean;
    skippedReason?: string;
    reference?: string;
    calls: ApiCall[];
  };
  /** Phase 2 — crafted deliveries at the developer's webhook URL. */
  checks: CheckResult[];
  /**
   * True when a precondition failed and Phase 2 was abandoned. `checks` then holds
   * exactly one entry explaining why, and the run carries NO conformance verdict —
   * consumers must not read an empty fail count as a clean bill of health.
   */
  blocked?: boolean;
  summary: {
    pass: number;
    fail: number;
    warn: number;
    unknown: number;
  };
}
