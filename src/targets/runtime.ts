import express from "express";
import type { AddressInfo } from "node:net";
import { mountBroken, mountFixed, mountState, newLedger } from "./handlers.ts";

export async function startSampleTarget(kind: "broken" | "fixed") {
  const app = express();
  let ledger = newLedger();
  const currentLedger = () => ledger;

  if (kind === "broken") mountBroken(app, "", currentLedger);
  else mountFixed(app, "", currentLedger);
  mountState(app, "", currentLedger, () => { ledger = newLedger(); });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    webhookUrl: `http://127.0.0.1:${port}/webhook`,
    stateUrl: `http://127.0.0.1:${port}/__state`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
