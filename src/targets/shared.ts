/** Shared state for the reference handlers. */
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
