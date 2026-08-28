/** Strength of the available evidence. */
export type Confidence =
  | "proven"
  | "inferred"
  | "inconclusive"
  | "advisory";

export type Status = "pass" | "fail" | "warn" | "unknown";

export interface CheckResult {
  id: string;
  title: string;
  stake: string;
  status: Status;
  confidence: Confidence;
  summary: string;
  evidence: string[];
  caveats?: string[];
  remediation?: string;
}

export interface ApiCall {
  method: string;
  path: string;
  requestBody?: unknown;
  httpStatus: number;
  ok: boolean;
  responseBody: unknown;
  ms: number;
  note: string;
}

export interface RunReport {
  runId?: string;
  startedAt: string;
  webhookUrl: string | null;
  lifecycle: {
    ran: boolean;
    skippedReason?: string;
    reference?: string;
    calls: ApiCall[];
  };
  checks: CheckResult[];
  blocked?: boolean;
  summary: {
    pass: number;
    fail: number;
    warn: number;
    unknown: number;
  };
}
