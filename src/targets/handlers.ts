import crypto from "node:crypto";
import express, { type Express } from "express";
import { DEMO_SECRET, newLedger, type Ledger } from "./shared.ts";

/**
 * THE BROKEN TARGET.
 *
 * Every line of the signature check below is copied from the example on
 * paystack.com/docs/payments/webhooks/ — the re-serialised body and the `==`
 * comparison both. The rest of the handler contains the other three defects Peekup
 * shipped. Nothing here is a strawman; this is what following the documentation
 * produces.
 */
export function mountBroken(app: Express, base: string, ledger: Ledger) {
  app.post(`${base}/webhook`, express.json(), (req, res) => {
    // ── Defect 1: HMAC over a re-serialisation of the parsed body ───────────
    // Verbatim from the docs. Works only while the bytes survive a JSON round-trip.
    const hash = crypto.createHmac("sha512", DEMO_SECRET).update(JSON.stringify(req.body)).digest("hex");

    // ── Defect 2: non-constant-time comparison, also verbatim from the docs ──
    if (hash != req.headers["x-paystack-signature"]) {
      ledger.rejected++;
      return res.status(401).json({ error: "Invalid signature" });
    }

    const event = req.body;
    if (event?.event === "charge.success") {
      // ── Defect 3: no idempotency. Paystack's retry policy credits this
      //    once per delivery — up to ~75 times over 72 hours.
      const naira = event.data.amount; // ── Defect 4: this is kobo, not Naira. 100× high.
      ledger.credits++;
      ledger.balance += naira;
      ledger.seenReferences.push(event.data.reference);
    }

    // ── Defect 5: trusts the payload; never calls /transaction/verify ────────
    res.status(200).json({ ok: true });
  });
}

/**
 * THE FIXED TARGET — the same handler written the way Peekup's is.
 */
export function mountFixed(app: Express, base: string, ledger: Ledger) {
  app.post(
    `${base}/webhook`,
    // Capture the bytes as received. This is the whole fix for the headline bug.
    express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }),
    async (req: any, res) => {
      const signature = String(req.headers["x-paystack-signature"] ?? "");
      const raw: Buffer = req.rawBody ?? Buffer.from(JSON.stringify(req.body));
      const expected = crypto.createHmac("sha512", DEMO_SECRET).update(raw).digest("hex");

      // Constant-time, and length-guarded so timingSafeEqual cannot throw.
      const a = Buffer.from(expected);
      const b = Buffer.from(signature);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        ledger.rejected++;
        return res.status(401).json({ error: "Invalid signature" });
      }

      const event = req.body;
      if (event?.event === "charge.success") {
        const reference: string = event.data.reference;

        // Idempotency: claim the reference before any balance moves. A replay
        // finds it already claimed and does nothing.
        if (ledger.seenReferences.includes(reference)) {
          return res.status(200).json({ ok: true, duplicate: true });
        }
        ledger.seenReferences.push(reference);

        // Units named for what they are, converted once at the boundary.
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

/** GET/DELETE /__state — the introspection that makes the replay check provable. */
export function mountState(app: Express, base: string, ledger: Ledger, reset: () => void) {
  app.get(`${base}/__state`, (_req, res) => res.json(ledger));
  app.delete(`${base}/__state`, (_req, res) => {
    reset();
    res.json({ ok: true });
  });
}

export { newLedger };
