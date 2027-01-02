const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.internal",
]);

function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return true;
  const [a, b] = o;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/** The eight 16-bit groups of an IPv6 address, or null when the text is not one. */
export function parseIPv6(text: string): number[] | null {
  if (!text.includes(":")) return null;
  const v4 = text.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(2).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return null;
    text = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const [head, tail = []] = halves.map((half) => (half ? half.split(":") : []));
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => parseInt(g, 16)) : null;
}

/** Local, link-local and multicast IPv6, and every form that carries a private IPv4 address inside it. */
function isPrivateIPv6(groups: number[]): boolean {
  const [first] = groups;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xff80) === 0xfe80 || first >= 0xff00) return true;
  const embedded = (high: number, low: number) => isPrivateIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  // ::a.b.c.d (also :: and ::1), ::ffff:a.b.c.d and ::ffff:0:a.b.c.d
  if (groups.slice(0, 4).every((g) => g === 0) && [0, 0xffff].includes(groups[4]) && [0, 0xffff].includes(groups[5])) return embedded(groups[6], groups[7]);
  if (first === 0x64 && groups[1] === 0xff9b) return groups[2] !== 0 || embedded(groups[6], groups[7]); // NAT64
  if (first === 0x2002) return embedded(groups[1], groups[2]); // 6to4
  return false;
}

/**
 * Creates an Error with status 400 for client-side validation failures.
 * @param message Error message
 * @returns Error object with status property set to 400
 */
function clientError(message: string): Error {
  const err = new Error(message);
  (err as Error & { status: number }).status = 400;
  return err;
}

/**
 * Validates and parses a URL, ensuring it's a public HTTP(S) URL and blocking private IPs, local hostnames, and embedded IPv4 addresses.
 * @param raw Raw URL string
 * @returns Parsed URL object
 * @throws Error with status 400 if URL is invalid or points to a blocked/private address
 */
export function assertPublicHttpUrl(raw: unknown): URL {
  if (typeof raw !== "string" || !raw.trim()) throw clientError("URL required");
  if (raw.length > 2048) throw clientError("URL too long");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw clientError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw clientError("Only http(s) URLs are allowed");
  }
  // "localhost." is the same host as "localhost", so the trailing dot goes before any comparison.
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || BLOCKED_HOSTS.has(host) || [".local", ".internal", ".localhost"].some((suffix) => host.endsWith(suffix))) {
    throw clientError("URL host is not allowed");
  }
  const ipv6 = parseIPv6(host);
  if (isPrivateIPv4(host) || (ipv6 && isPrivateIPv6(ipv6)) || (host.includes(":") && !ipv6)) {
    throw clientError("Private addresses are not allowed");
  }
  return url;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function bytesFromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-f]/gi, "");
  if (clean.length % 2 !== 0) return new Uint8Array(0);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Parses JSON request body, throwing a 400 error if parsing fails.
 * @param request HTTP request with JSON body
 * @returns Parsed JSON object
 * @throws Error with status 400 if JSON is invalid
 */
export async function parseJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw clientError("Invalid JSON body");
  }
  // Every route destructures an object; null, arrays and primitives would otherwise throw a TypeError (500).
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw clientError("JSON object body required");
  return body as T;
}

export function assertSafeObjectKey(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw clientError("Object key required");
  const key = raw.trim().replace(/^\/+/, "");
  if (!key || key.includes("..") || key.includes("\\") || key.startsWith("/") || key.includes("\0")) {
    throw clientError("Invalid object key");
  }
  return key;
}

export const SANDBOX_ROOT = "/workspace";

/**
 * Normalizes a sandbox file path and confines it to SANDBOX_ROOT.
 * Relative paths resolve under /workspace; absolute paths must already be under it.
 * Rejects "..", NUL, backslashes and over-long paths so a caller cannot reach
 * /etc, /proc or the container runtime through /api/sandbox/read|write.
 * @param raw Path supplied by the client
 * @returns Absolute, normalized path under /workspace
 * @throws Error with status 400 if the path is missing, malformed or escapes the root
 */
export function assertSafeSandboxPath(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw clientError("path required");
  const input = raw.trim();
  if (input.length > 1024 || input.includes("\0") || input.includes("\\")) throw clientError("Invalid sandbox path");
  const absolute = input.startsWith("/");
  const segments = input.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === "..")) throw clientError("Invalid sandbox path");
  const rootSegments = SANDBOX_ROOT.split("/").filter(Boolean);
  if (absolute) {
    const underRoot = rootSegments.every((s, i) => segments[i] === s);
    if (!underRoot) throw clientError(`Sandbox paths must be under ${SANDBOX_ROOT}`);
    if (segments.length === rootSegments.length) throw clientError("Sandbox path must name a file");
    return "/" + segments.join("/");
  }
  if (!segments.length) throw clientError("Sandbox path must name a file");
  return SANDBOX_ROOT + "/" + segments.join("/");
}
