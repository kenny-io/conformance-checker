import crypto from "node:crypto";
import express, { type Express, type Request } from "express";
import { DEMO_SECRET, newLedger, type Ledger } from "./shared.ts";

/** Documentation-derived reference handler. */
type LedgerSource = Ledger | ((req: Request) => Ledger);
const resolveLedger = (source: LedgerSource, req: Request) =>
  typeof source === "function" ? source(req) : source;

export function mountBroken(app: Express, base: string, source: LedgerSource, secretKey = DEMO_SECRET) {
  app.post(`${base}/webhook`, express.json(), (req, res) => {
    const ledger = resolveLedger(source, req);
    // Hashes parsed JSON instead of the received bytes.
    const hash = crypto.createHmac("sha512", secretKey).update(JSON.stringify(req.body)).digest("hex");

    // Uses a non-constant-time comparison.
    if (hash != req.headers["x-paystack-signature"]) {
      ledger.rejected++;
      return res.status(401).json({ error: "Invalid signature" });
    }

    const event = req.body;
    if (event?.event === "charge.success") {
      // Replays are not deduplicated.
      const naira = event.data.amount; // The provider amount is in kobo.
      ledger.credits++;
      ledger.balance += naira;
      ledger.seenReferences.push(event.data.reference);
    }

    // Trusts the payload without verifying the transaction.
    res.status(200).json({ ok: true });
  });
}

/** Corrected reference handler. */
export function mountFixed(app: Express, base: string, source: LedgerSource, secretKey = DEMO_SECRET) {
  app.post(
    `${base}/webhook`,
    // Capture the request bytes before parsing.
    express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }),
    async (req: any, res) => {
      const ledger = resolveLedger(source, req);
      const signature = String(req.headers["x-paystack-signature"] ?? "");
      const raw: Buffer = req.rawBody ?? Buffer.from(JSON.stringify(req.body));
      const expected = crypto.createHmac("sha512", secretKey).update(raw).digest("hex");

      // Guard the length before timingSafeEqual.
      const a = Buffer.from(expected);
      const b = Buffer.from(signature);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        ledger.rejected++;
        return res.status(401).json({ error: "Invalid signature" });
      }

      const event = req.body;
      if (event?.event === "charge.success") {
        const reference: string = event.data.reference;

        // Claim the reference before changing the balance.
        if (ledger.seenReferences.includes(reference)) {
          return res.status(200).json({ ok: true, duplicate: true });
        }
        ledger.seenReferences.push(reference);

        // Convert once at the provider boundary.
        const amountKobo: number = event.data.amount;
        const amountNaira = amountKobo / 100;

        ledger.credits++;
        ledger.balance += amountNaira;
      }

      // Acknowledge immediately; real work belongs on a queue.
      res.status(200).json({ ok: true });
    },
  );
}

/** Ledger state used by the replay check. */
export function mountState(app: Express, base: string, source: LedgerSource, reset: (req: Request) => void) {
  app.get(`${base}/__state`, (req, res) => res.json(resolveLedger(source, req)));
  app.delete(`${base}/__state`, (req, res) => {
    reset(req);
    res.json({ ok: true });
  });
}

export { newLedger };
