/**
 * Shared scaffolding for the two demo targets.
 *
 * They exist so the checker can be demonstrated in thirty seconds without anyone
 * owning a broken integration: point it at /broken and the board is red, point it
 * at /fixed and it is green. Same event stream, two implementations.
 *
 * Both expose GET /__state so the replay check can upgrade from "inconclusive" to
 * "proven" — that endpoint is the demo standing in for the database this tool
 * cannot otherwise see.
 */
export const DEMO_SECRET = "sk_test_demo_shared_secret_for_targets";

export interface Ledger {
  credits: number;
  balance: number;
  seenReferences: string[];
  rejected: number;
}

export function newLedger(): Ledger {
  return { credits: 0, balance: 0, seenReferences: [], rejected: 0 };
}
