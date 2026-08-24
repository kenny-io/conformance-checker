import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./runner.ts";
import { LiveKeyRefused } from "./paystack.ts";
import { mountBroken, mountFixed, mountState, newLedger } from "./targets/handlers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Is a URL pointing somewhere the hosted instance must never be aimed at?
 *
 * Loopback, RFC1918, carrier-grade NAT, and link-local — the last of which is
 * 169.254.169.254, the cloud metadata endpoint, i.e. the credential store.
 * Unparseable input is refused rather than guessed at.
 */
export function isPrivateTarget(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return true;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;

  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0") return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true; // link-local — cloud metadata lives here
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true; // CGNAT
  if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) return true; // ULA / link-local v6
  return false;
}

export interface AppOptions {
  /**
   * Permit probing private and loopback addresses.
   *
   * This is CONFIGURATION, never inferred from the request. An earlier version
   * decided it per-request from `req.ip` — which, behind a proxy with
   * `trust proxy` enabled, is read straight out of `X-Forwarded-For`. Any remote
   * caller could send `X-Forwarded-For: 127.0.0.1`, be classified as local, and
   * skip the check entirely, turning a public deployment into an SSRF proxy into
   * its own network (169.254.169.254 included).
   *
   * The rule now: off unless the operator explicitly turned it on. It is set by
   * `npm run dev` for local demo work and is deliberately absent from
   * railway.json and nixpacks.toml, so a deployed instance can never have it.
   */
  allowPrivateTargets?: boolean;
}

export function createApp(opts: AppOptions = {}) {
  const allowPrivateTargets = opts.allowPrivateTargets ?? process.env.ALLOW_PRIVATE_TARGETS === "1";
  const app = express();

  // NOTE: `trust proxy` is deliberately NOT set. Nothing here needs req.ip, and
  // leaving it unset removes the temptation to re-derive a trust decision from a
  // client-supplied header. If rate limiting is added later and needs a real
  // client IP, that is the moment to reconsider — not before.

  // ── Demo targets, mounted in-process ────────────────────────────────────────
  // Registered before the global json parser so the fixed target's raw-body
  // capture sees unparsed bytes.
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

  app.get("/healthz", (_req, res) => res.json({ ok: true, allowPrivateTargets }));

  app.post("/api/run", async (req, res) => {
    const { secretKey, webhookUrl, stateUrl } = req.body ?? {};

    if (!webhookUrl && !secretKey) {
      return res.status(400).json({ error: "Supply a webhook URL, a test secret key, or both." });
    }

    // Both URLs are fetched, so both are gated — by config, not by the caller.
    if (!allowPrivateTargets) {
      for (const candidate of [webhookUrl, stateUrl]) {
        if (candidate && isPrivateTarget(candidate)) {
          return res.status(400).json({
            error:
              `Refusing to probe "${String(candidate).slice(0, 120)}" — it resolves to a private, ` +
              `loopback, or link-local address. To test a localhost target, run the checker on your ` +
              `own machine with \`npm run dev\` (which sets ALLOW_PRIVATE_TARGETS=1) or use the CLI: ` +
              `npm run check -- --webhook-url=…`,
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

  return app;
}
