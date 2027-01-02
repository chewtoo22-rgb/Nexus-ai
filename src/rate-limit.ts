import { DurableObject } from "cloudflare:workers";
import { normalizeEmail } from "./auth";
import { parseIPv6 } from "./security";

export interface RateLimitConfig { maxRequests: number; windowSeconds: number; }
export interface RateLimitResult { allowed: boolean; remaining: number; resetAt: number; }
const DEFAULT_LIMIT: RateLimitConfig = { maxRequests: 100, windowSeconds: 3600 };
const AGENT_LIMITS: Record<string, RateLimitConfig> = {
  nexus: { maxRequests: 100, windowSeconds: 3600 }, builder: { maxRequests: 50, windowSeconds: 3600 },
  researcher: { maxRequests: 50, windowSeconds: 3600 }, creative: { maxRequests: 50, windowSeconds: 3600 }, analyst: { maxRequests: 50, windowSeconds: 3600 },
  voice: { maxRequests: 100, windowSeconds: 3600 },
  // Credential endpoints (/api/auth/login, /authorize, /setup): tighter bucket per client network against brute force.
  auth: { maxRequests: 10, windowSeconds: 900 },
  // Sign-in attempts for one email from networks it has not signed in from before, however many of them there are.
  account: { maxRequests: 30, windowSeconds: 3600 },
};

/**
 * Counts the requests of one bucket (one object per bucket and caller). Reading and writing the count happen in one
 * synchronous step inside a single object, so requests sent at the same moment cannot all read the same old count.
 */
export class RateLimiter extends DurableObject {
  async hit(maxRequests: number, windowSeconds: number): Promise<RateLimitResult> {
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    const kv = this.ctx.storage.kv;
    const hits = (kv.get<number[]>("hits") ?? []).filter((ts) => ts > now - windowMs);
    if (hits.length >= maxRequests) return { allowed: false, remaining: 0, resetAt: hits[0] + windowMs };
    hits.push(now);
    kv.put("hits", hits);
    await this.ctx.storage.setAlarm(now + windowMs); // moved on by every counted request, so it fires once the bucket is empty
    return { allowed: true, remaining: maxRequests - hits.length, resetAt: now + windowMs };
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/** Counts one request against a bucket. If the counter cannot be reached the request is refused, not waved through. */
export async function checkRateLimit(env: any, identifier: string, agentType?: string): Promise<RateLimitResult> {
  const { maxRequests, windowSeconds } = agentType ? (AGENT_LIMITS[agentType] || DEFAULT_LIMIT) : DEFAULT_LIMIT;
  try {
    const limiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${agentType || "default"}:${identifier}`));
    return await limiter.hit(maxRequests, windowSeconds);
  } catch (error) {
    console.error("Rate limiter unavailable:", error);
    return { allowed: false, remaining: 0, resetAt: Date.now() + 30_000 };
  }
}

/** Who a request counts against: the IPv4 address, or the /64 an IPv6 address is in, since one customer usually holds a whole /64. */
export function clientKey(request: Request): string {
  const ip = (request.headers.get("CF-Connecting-IP") || "unknown").trim().toLowerCase();
  const groups = parseIPv6(ip);
  if (!groups) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

const knownNetworkKey = (request: Request, email: string) => `signin:${normalizeEmail(email)}:${clientKey(request)}`;

/**
 * The limit per email, on top of the one per network. Networks the account has signed in from before skip it, so somebody
 * guessing from elsewhere cannot lock the owner out.
 */
export async function checkSignInLimit(env: any, request: Request, email: string): Promise<RateLimitResult> {
  if (await env.CACHE.get(knownNetworkKey(request, email))) return { allowed: true, remaining: 1, resetAt: Date.now() };
  return checkRateLimit(env, normalizeEmail(email), "account");
}

export async function rememberSignIn(env: any, request: Request, email: string): Promise<void> {
  // A failed write only means the next sign-in counts against the email again.
  await env.CACHE.put(knownNetworkKey(request, email), "1", { expirationTtl: 90 * 24 * 60 * 60 }).catch((e: unknown) => console.error("Could not remember the network:", e));
}

export function getRateLimitHeaders(result: { remaining: number; resetAt: number }): Record<string, string> {
  return { "X-RateLimit-Remaining": String(result.remaining), "X-RateLimit-Reset": String(Math.floor(result.resetAt / 1000)) };
}
