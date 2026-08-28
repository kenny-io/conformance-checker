/** Standalone corrected reference on port 4002. */
import express from "express";
import { mountFixed, mountState, newLedger } from "./handlers.ts";

const app = express();
const ledger = newLedger();

mountFixed(app, "", ledger);
mountState(app, "", ledger, () => {
  Object.assign(ledger, newLedger());
  ledger.seenReferences.length = 0;
});

const port = Number(process.env.PORT ?? 4002);
app.listen(port, () => {
  console.log(`Corrected reference → http://localhost:${port}/webhook`);
  console.log(`  state             → http://localhost:${port}/__state`);
});
