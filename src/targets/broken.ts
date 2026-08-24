/** Standalone broken target — `npm run target:broken`. Port 4001. */
import express from "express";
import { mountBroken, mountState, newLedger } from "./handlers.ts";

const app = express();
let ledger = newLedger();

mountBroken(app, "", ledger);
mountState(app, "", ledger, () => {
  const fresh = newLedger();
  Object.assign(ledger, fresh);
  ledger.seenReferences.length = 0;
});

const port = Number(process.env.PORT ?? 4001);
app.listen(port, () => {
  console.log(`BROKEN demo target  → http://localhost:${port}/webhook`);
  console.log(`  state             → http://localhost:${port}/__state`);
  console.log(`  Signature check copied verbatim from paystack.com/docs.`);
});
