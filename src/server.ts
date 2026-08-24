import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./runner.ts";
import { LiveKeyRefused } from "./paystack.ts";
import { mountBroken, mountFixed, mountState, newLedger } from "./targets/handlers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.set("trust proxy", 1);

// ── The demo targets, mounted in-process ──────────────────────────────────────
// This is what makes the public URL self-demonstrating: a reviewer with no Paystack
// account and nothing installed can still get a red board and a green board.
const brokenLedger = newLedger();
const fixedLedger = newLedger();
mountBroken(app, "/demo/broken", brokenLedger);
mountState(app, "/demo/broken", brokenLedger, () => {
  Object.assign(brokenLedger, newLedger());
  brokenLedger.seenReferences.length = 0;
});
mountFixed(app, "/demo/fixed", fixedLedger);
mountState(app, "/demo/fixed", fixedLedger, () => {
  Object.assign(fixedLedger, newLedger());
  fixedLedger.seenReferences.length = 0;
});

app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/healthz", (_req, res) => res.json({ ok: true }));

app.post("/api/run", async (req, res) => {
  const { secretKey, webhookUrl, stateUrl } = req.body ?? {};

  if (!webhookUrl && !secretKey) {
    return res.status(400).json({ error: "Supply a webhook URL, a test secret key, or both." });
  }

  // Never probe a loopback/private address on behalf of a remote caller — that
  // would turn a public deployment into an SSRF proxy into its own network.
  // Both URLs are fetched, so both are guarded.
  if (isRemote(req)) {
    for (const candidate of [webhookUrl, stateUrl]) {
      if (candidate && isPrivateTarget(candidate)) {
        return res.status(400).json({
          error:
            "Refusing to probe a private or loopback address from the hosted instance. " +
            "Run the checker locally (npm run check) to test localhost targets.",
        });
      }
    }
  }

  try {
    const report = await run({ secretKey, webhookUrl, stateUrl });
    res.json(report);
  } catch (err: any) {
    if (err instanceof LiveKeyRefused) return res.status(400).json({ error: err.message });
    console.error("[run]", err);
    res.status(500).json({ error: err?.message ?? "Run failed" });
  }
});

function isRemote(req: express.Request): boolean {
  const ip = req.ip ?? "";
  return !(ip.includes("127.0.0.1") || ip === "::1" || ip.endsWith("::ffff:127.0.0.1"));
}

function isPrivateTarget(raw: string): boolean {
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    if (/^169\.254\./.test(h)) return true; // link-local / cloud metadata
    return false;
  } catch {
    return true; // unparseable → refuse
  }
}

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`Paystack Conformance Checker → http://localhost:${port}`);
  console.log(`  demo broken target → http://localhost:${port}/demo/broken/webhook`);
  console.log(`  demo fixed target  → http://localhost:${port}/demo/fixed/webhook`);
});
