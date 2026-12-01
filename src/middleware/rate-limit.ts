import { hasProxyKey } from "../utils/proxy-key";

// Only requests that Cloudflare's cache cannot answer come here. The Free plan has one rate limit
// rule and the app sites use it, so the proxy counts its own requests.
const WINDOW_MS = 10_000;
const MAX_REQUESTS = 300;
// "log" only reports, so we can see real viewers before anyone is refused.
const blocks = process.env.RATE_LIMIT === "block";

let counts = new Map<string, number>();
let windowEnds = 0;

// One IPv6 user owns a whole /64. The short form "a:b::c" must give the same /64 each time.
function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = ip.includes("::") ? Math.max(0, 8 - left.length - right.length) : 0;
  return [...left, ...Array.from({ length: zeros }, () => "0"), ...right].slice(0, 4).join(":");
}

export default defineEventHandler((event) => {
  // Cloudflare sets this header, and only the tunnel reaches this server. Checks over SSH have none.
  const ip = getRequestHeader(event, "cf-connecting-ip");
  if (!ip || isPreflightRequest(event) || hasProxyKey(event)) return;

  const now = Date.now();
  if (now >= windowEnds) {
    counts = new Map();
    windowEnds = now + WINDOW_MS;
  }
  const key = clientKey(ip);
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  if (count <= MAX_REQUESTS) return;

  if (count === MAX_REQUESTS + 1) console.warn(`[rate-limit] ${blocks ? "BLOCK" : "LOG"} ${key}`);
  if (!blocks) return;
  setResponseHeaders(event, {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "Retry-After": String(Math.ceil((windowEnds - now) / 1000)),
  });
  throw createError({ statusCode: 429, statusMessage: "Too many requests" });
});
