/**
 * CLI — `npm run check -- --webhook-url=… [--state-url=…]`
 *
 * Reads PAYSTACK_SECRET_KEY from the environment. Deliberately does NOT load a
 * .env from a parent directory: this repo sits next to a production codebase whose
 * .env holds live keys, and silently inheriting those is exactly the accident the
 * sk_test_ guard exists to prevent.
 */
import { run } from "./runner.ts";
import { LiveKeyRefused } from "./paystack.ts";
import type { CheckResult, RunReport } from "./types.ts";

const KNOWN_FLAGS = new Set(["webhook-url", "state-url", "secret-key"]);

// Unknown flags are a hard error, never a silent no-op. `--secret-key=…` used not to
// exist and was ignored, which quietly downgraded a full run to a Phase-1-skipped one
// and looked exactly like "the key didn't work" — the same silent-failure shape this
// tool exists to catch.
const args = new Map<string, string>();
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (!m) {
    console.error(`Unrecognised argument: ${a}\nExpected --flag=value.`);
    process.exit(2);
  }
  if (!KNOWN_FLAGS.has(m[1]!)) {
    console.error(`Unknown flag --${m[1]}\nKnown flags: ${[...KNOWN_FLAGS].map((f) => "--" + f).join(", ")}`);
    process.exit(2);
  }
  args.set(m[1]!, m[2]!);
}

const ICON: Record<CheckResult["status"], string> = {
  pass: "[32m PASS [0m",
  fail: "[31m FAIL [0m",
  warn: "[33m WARN [0m",
  unknown: "[90m  ??  [0m",
};

const CONF: Record<CheckResult["confidence"], string> = {
  proven: "proven",
  inferred: "inferred",
  inconclusive: "inconclusive",
  advisory: "advisory",
};

function wrap(text: string, indent = 8, width = 92): string {
  const pad = " ".repeat(indent);
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > width - indent) {
      lines.push(pad + line.trim());
      line = w;
    } else line += " " + w;
  }
  if (line.trim()) lines.push(pad + line.trim());
  return lines.join("\n");
}

function print(report: RunReport) {
  console.log("");
  console.log("  Paystack Integration Conformance Checker");
  console.log("  " + "─".repeat(70));

  if (report.lifecycle.ran) {
    console.log(`\n  Phase 1 — live calls to api.paystack.co (test mode)`);
    console.log(`  reference: ${report.lifecycle.reference}\n`);
    for (const c of report.lifecycle.calls) {
      const mark = c.ok ? "[32m✓[0m" : "[31m✗[0m";
      console.log(`   ${mark} ${c.method.padEnd(4)} ${c.path.padEnd(46)} ${c.httpStatus} ${c.ms}ms`);
    }
  } else {
    console.log(`\n  Phase 1 — skipped`);
    console.log(wrap(report.lifecycle.skippedReason ?? "", 4));
  }

  console.log(`\n  Phase 2 — conformance checks\n`);
  for (const c of report.checks) {
    console.log(`  ${ICON[c.status]} ${c.title}  [90m(${CONF[c.confidence]})[0m`);
    console.log(wrap(c.summary, 8));
    for (const e of c.evidence) console.log(`        [90m· ${e}[0m`);
    if (c.caveats?.length) {
      console.log(`        [90mcaveats:[0m`);
      for (const v of c.caveats) console.log(wrap("· " + v, 10));
    }
    if (c.remediation) console.log(wrap("→ " + c.remediation, 8));
    if (c.peekup) console.log(wrap(`peekup ${c.peekup.commit}: ${c.peekup.note}`, 8));
    console.log("");
  }

  const s = report.summary;
  console.log("  " + "─".repeat(70));
  if (report.blocked) {
    // Deliberately NOT a pass/fail tally. Printing "0 fail" here is exactly the
    // false all-clear this gate exists to prevent.
    console.log("  [33mNO VERDICT[0m — Phase 2 stopped at a precondition. Nothing was tested.\n");
  } else {
    console.log(`  ${s.pass} pass · ${s.fail} fail · ${s.warn} warn · ${s.unknown} inconclusive\n`);
  }
}

try {
  const report = await run({
    secretKey: args.get("secret-key") ?? process.env.PAYSTACK_SECRET_KEY,
    webhookUrl: args.get("webhook-url"),
    stateUrl: args.get("state-url"),
  });
  print(report);
  // A blocked run carries no verdict. Exiting 0 would let CI read "0 failures" as
  // a pass for an endpoint that was never actually tested.
  process.exit(report.blocked || report.summary.fail > 0 ? 1 : 0);
} catch (err: any) {
  if (err instanceof LiveKeyRefused) {
    console.error(`\n  [31m${err.message}[0m\n`);
    process.exit(2);
  }
  console.error(err);
  process.exit(2);
}
