import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) blocked.addSubnet(network, prefix, "ipv4");

for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const) blocked.addSubnet(network, prefix, "ipv6");

export class UnsafeTargetError extends Error {}

function hostname(raw: string): string {
  return raw.toLowerCase().replace(/^\[|\]$/g, "").replace(/%25.*$/, "");
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return true;
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

function parseTarget(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeTargetError("Target is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeTargetError("Only http and https targets are supported.");
  }
  if (url.username || url.password) {
    throw new UnsafeTargetError("Credentials in target URLs are not supported.");
  }
  return url;
}

async function resolveTarget(url: URL, allowPrivateTargets: boolean) {
  const host = hostname(url.hostname);
  if (!host) throw new UnsafeTargetError("Target hostname is missing.");
  if (!allowPrivateTargets && (host === "localhost" || host.endsWith(".localhost"))) {
    throw new UnsafeTargetError("Target resolves to a private, loopback, or link-local address.");
  }

  const literalFamily = isIP(host);
  const addresses = literalFamily
    ? [{ address: host, family: literalFamily }]
    : await dns.lookup(host, { all: true, verbatim: true }).catch(() => []);

  if (!addresses.length) throw new UnsafeTargetError("Target hostname could not be resolved.");
  if (!allowPrivateTargets && addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new UnsafeTargetError("Target resolves to a private, loopback, or link-local address.");
  }
  return { host, address: addresses[0]!.address, family: addresses[0]!.family };
}

/** Resolve and validate every target address. */
export async function assertSafeTarget(raw: string, allowPrivateTargets = false): Promise<void> {
  await resolveTarget(parseTarget(raw), allowPrivateTargets);
}

export interface RequestUrlOptions {
  method?: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  allowPrivateTargets?: boolean;
  maxResponseBytes?: number;
}

export interface RequestUrlResponse {
  status: number;
  ok: boolean;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/** Fetch a validated URL while pinning the resolved address. */
export async function requestUrl(raw: string, opts: RequestUrlOptions = {}): Promise<RequestUrlResponse> {
  const url = parseTarget(raw);
  const resolved = await resolveTarget(url, opts.allowPrivateTargets ?? false);
  const transport = url.protocol === "https:" ? https : http;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxResponseBytes = opts.maxResponseBytes ?? 1_048_576;

  const body = await new Promise<Buffer>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: resolved.address,
        family: resolved.family,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? "GET",
        headers: { ...opts.headers, host: url.host },
        servername: isIP(resolved.host) ? undefined : resolved.host,
        signal: controller.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxResponseBytes) {
            req.destroy(new Error("Target response exceeded the size limit."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          clearTimeout(timer);
          const data = Buffer.concat(chunks);
          const status = res.statusCode ?? 0;
          resolve(Object.assign(data, { __status: status }));
        });
      },
    );
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });

  const status = (body as Buffer & { __status?: number }).__status ?? 0;
  const text = body.toString("utf8");
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}
