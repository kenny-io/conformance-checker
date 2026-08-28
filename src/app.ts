import express from "express";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { run, type RunOptions } from "./runner.ts";
import { LiveKeyRefused } from "./paystack.ts";
import { mountBroken, mountFixed, mountState, newLedger } from "./targets/handlers.ts";
import { startSampleTarget } from "./targets/runtime.ts";
import { assertSafeTarget, isPrivateAddress, UnsafeTargetError } from "./safe-http.ts";
import type { Ledger } from "./targets/shared.ts";

/** Fast host check. Network requests use assertSafeTarget(). */
export function isPrivateTarget(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return true;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;

  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  return isIP(h) ? isPrivateAddress(h) : false;
}

export interface AppOptions {
  allowPrivateTargets?: boolean;
  allowKeylessSamples?: boolean;
  demoTestKey?: string;
  prefillTestKey?: string;
  paystackClientFactory?: RunOptions["paystackClientFactory"];
  serveStatic?: boolean;
}

export function assertHostedTargetPolicy(webhookUrl?: string, stateUrl?: string): void {
  if (stateUrl && !webhookUrl) {
    throw new UnsafeTargetError("A state URL requires a webhook URL.");
  }
  let webhook: URL | undefined;
  let state: URL | undefined;
  try {
    webhook = webhookUrl ? new URL(webhookUrl) : undefined;
    state = stateUrl ? new URL(stateUrl) : undefined;
  } catch {
    throw new UnsafeTargetError("Target is not a valid URL.");
  }
  for (const target of [webhook, state].filter(Boolean) as URL[]) {
    if (target.protocol !== "https:") {
      throw new UnsafeTargetError("Hosted custom targets must use HTTPS.");
    }
  }
  if (webhook && state && webhook.origin !== state.origin) {
    throw new UnsafeTargetError("The state URL must use the same origin as the webhook URL.");
  }
}

export function createApp(opts: AppOptions = {}) {
  const allowPrivateTargets = opts.allowPrivateTargets ?? process.env.ALLOW_PRIVATE_TARGETS === "1";
  const allowKeylessSamples = opts.allowKeylessSamples ?? false;
  const demoTestKey = opts.demoTestKey ?? process.env.PAYSTACK_DEMO_TEST_KEY;
  const prefillTestKey = opts.prefillTestKey ?? process.env.PAYSTACK_PREFILL_TEST_KEY;
  const serveStatic = opts.serveStatic ?? true;
  const app = express();
  let activeRuns = 0;
  const maxActiveRuns = 2;
  const clientRuns = new Map<string, { count: number; resetAt: number }>();
  const maxRunsPerMinute = 10;

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
        "object-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
        "script-src 'self' 'unsafe-inline'; connect-src 'self'",
    );
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    next();
  });

  // Mount samples before the global parser to preserve raw bytes.
  const demoLedgers = {
    broken: new Map<string, Ledger>(),
    fixed: new Map<string, Ledger>(),
  };
  const ledgerFor = (kind: "broken" | "fixed") => (req: express.Request) => {
    const runId = typeof req.query.runId === "string" ? req.query.runId : "anonymous";
    let ledger = demoLedgers[kind].get(runId);
    if (!ledger) {
      ledger = newLedger();
      demoLedgers[kind].set(runId, ledger);
    }
    return ledger;
  };
  const resetLedger = (kind: "broken" | "fixed") => (req: express.Request) => {
    const runId = typeof req.query.runId === "string" ? req.query.runId : "anonymous";
    demoLedgers[kind].set(runId, newLedger());
  };
  mountBroken(app, "/demo/broken", ledgerFor("broken"));
  mountState(app, "/demo/broken", ledgerFor("broken"), resetLedger("broken"));
  mountFixed(app, "/demo/fixed", ledgerFor("fixed"));
  mountState(app, "/demo/fixed", ledgerFor("fixed"), resetLedger("fixed"));

  app.use(express.json({ limit: "256kb" }));
  if (serveStatic) {
    const publicDirectory = path.join(process.cwd(), "public");
    app.use(express.static(publicDirectory, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-store");
      },
    }));

    app.get("/audit", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.sendFile(path.join(publicDirectory, "audit.html"));
    });
  }

  app.get("/api/local-config", (req, res) => {
    const remoteAddress = req.socket.remoteAddress?.toLowerCase() ?? "";
    const isLoopback =
      remoteAddress === "::1" ||
      remoteAddress.startsWith("127.") ||
      remoteAddress.startsWith("::ffff:127.");
    const safeTestKey = typeof prefillTestKey === "string" && prefillTestKey.startsWith("sk_test_");

    if (!allowPrivateTargets || !isLoopback || !safeTestKey) return res.sendStatus(404);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ secretKey: prefillTestKey });
  });

  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  app.post("/api/run", async (req, res) => {
    const { secretKey, webhookUrl, stateUrl, demoTarget } = req.body ?? {};

    if (!webhookUrl && !secretKey && !demoTarget) {
      return res.status(400).json({ error: "Supply a webhook URL, a test secret key, or both." });
    }
    if (demoTarget !== undefined && demoTarget !== "broken" && demoTarget !== "fixed") {
      return res.status(400).json({ error: "demoTarget must be \"broken\" or \"fixed\"." });
    }
    const effectiveSecretKey = demoTarget ? (secretKey || demoTestKey) : secretKey;
    if (demoTarget && !effectiveSecretKey && !allowKeylessSamples) {
      return res.status(400).json({
        error: "Supply a Paystack test key to run the reference against a real test transaction.",
      });
    }
    if ([webhookUrl, stateUrl].some((value) => value !== undefined && typeof value !== "string")) {
      return res.status(400).json({ error: "webhookUrl and stateUrl must be strings." });
    }
    if (secretKey !== undefined && typeof secretKey !== "string") {
      return res.status(400).json({ error: "secretKey must be a string." });
    }
    if (typeof secretKey === "string" && secretKey.length > 256) {
      return res.status(400).json({ error: "secretKey is unexpectedly long." });
    }
    if ([webhookUrl, stateUrl].some((value) => typeof value === "string" && value.length > 2048)) {
      return res.status(400).json({ error: "Target URLs must be 2,048 characters or fewer." });
    }
    if (activeRuns >= maxActiveRuns) {
      res.setHeader("Retry-After", "10");
      return res.status(429).json({ error: "The checker is busy. Retry in a few seconds." });
    }

    const clientAddress = req.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const rate = clientRuns.get(clientAddress);
    const current = !rate || rate.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : rate;
    if (current.count >= maxRunsPerMinute) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((current.resetAt - now) / 1000))));
      return res.status(429).json({ error: "Too many audits from this client. Retry after the current minute." });
    }
    current.count++;
    clientRuns.set(clientAddress, current);
    if (clientRuns.size > 1_000) {
      for (const [address, entry] of clientRuns) if (entry.resetAt <= now) clientRuns.delete(address);
    }

    const auditId = randomUUID();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Conformance-Run-ID", auditId);

    let targetWebhookUrl = webhookUrl as string | undefined;
    let targetStateUrl = stateUrl as string | undefined;
    let sampleTarget: Awaited<ReturnType<typeof startSampleTarget>> | undefined;

    activeRuns++;
    try {
      if (demoTarget) {
        sampleTarget = await startSampleTarget(demoTarget, effectiveSecretKey);
        targetWebhookUrl = sampleTarget.webhookUrl;
        targetStateUrl = sampleTarget.stateUrl;
      }
      console.log(`[audit ${auditId.slice(0, 8)}] started · ${demoTarget ? `${demoTarget} sample` : "custom target"}`);
      if (!demoTarget && !allowPrivateTargets) {
        assertHostedTargetPolicy(targetWebhookUrl, targetStateUrl);
        await Promise.all(
          [targetWebhookUrl, targetStateUrl].filter(Boolean).map((candidate) => assertSafeTarget(candidate!, false)),
        );
      }
      const report = await run({
        secretKey: effectiveSecretKey,
        webhookUrl: targetWebhookUrl,
        stateUrl: targetStateUrl,
        allowPrivateTargets: demoTarget ? true : allowPrivateTargets,
        demoTarget: Boolean(demoTarget),
        paystackClientFactory: opts.paystackClientFactory,
      });
      console.log(
        `[audit ${auditId.slice(0, 8)}] complete · ${report.summary.pass} pass, ` +
        `${report.summary.fail} fail, ${report.summary.warn} warn, ${report.summary.unknown} unknown`,
      );
      res.json(report);
    } catch (err: any) {
      if (err instanceof LiveKeyRefused) return res.status(400).json({ error: err.message });
      if (err instanceof UnsafeTargetError) {
        return res.status(400).json({
          error:
            `Refusing to probe "${String(targetWebhookUrl ?? targetStateUrl).slice(0, 120)}" — ` +
            `${err.message} Use the local CLI or \`npm run dev\` for private targets.`,
        });
      }
      console.error("[run]", err);
      res.status(500).json({ error: err?.message ?? "Run failed" });
    } finally {
      activeRuns--;
      try {
        await sampleTarget?.close();
      } catch (error) {
        console.error("[sample cleanup]", error);
      }
    }
  });

  return app;
}
