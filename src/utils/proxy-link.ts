// simple-proxy links carry a sealed token: the upstream URL, its headers, the one route that takes
// it and an expiry. AES-GCM checks the token, so a changed token fails.
// simple-proxy, mahoraga and flux-v2 hold the same copy of this file; reelflux and nanika-relay
// hold a WebCrypto copy. seal-vectors.json in each repo keeps all five the same.
import { createCipheriv, createDecipheriv, createHash, createHmac } from "node:crypto";

export type ProxyRoute = "m3u8" | "ts" | "image" | "dramabox";
export type ProxyHeaders = { Referer?: string; Origin?: string; "User-Agent"?: string };
export type ProxyLink = { route: ProxyRoute; url: string; headers: ProxyHeaders; expires: number };

const HOUR = 3600;
const DAY = 24 * HOUR;

// A link works for at least `min` seconds, and its expiry moves in steps. Links stay the same
// within a step, because a new link is a new Cloudflare cache key. `min` must be longer than every
// cache that holds the link: 6.5 h for reelflux episodes, 7 days for segments, 9 days for posters.
export const LIFETIMES: Record<ProxyRoute, { min: number; step: number }> = {
  m3u8: { min: 12 * HOUR, step: HOUR },
  ts: { min: 7 * DAY, step: 7 * DAY },
  dramabox: { min: 7 * DAY, step: 7 * DAY },
  image: { min: 14 * DAY, step: 14 * DAY },
};

function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

/** Each URL steps at its own moment, so the links do not all change together. */
export function linkExpiry(url: string, min: number, step: number, now = Date.now() / 1000) {
  const offset = hash32(url) % step;
  return Math.ceil((now + offset) / step) * step - offset + min;
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const keysByName = new Map<string, { aes: Buffer; mac: Buffer }>();

function getKeys(secret: string, purpose: string) {
  const name = `${purpose}\0${secret}`;
  let keys = keysByName.get(name);
  if (!keys) {
    const derive = (part: string) => createHash("sha256").update(`${purpose}-${part}\0${secret}`);
    keys = { aes: derive("aes").digest(), mac: derive("nonce").digest() };
    keysByName.set(name, keys);
  }
  return keys;
}

// The nonce is an HMAC of the text: the same text always gives the same token, and a nonce repeats
// only for the same text. `purpose` keeps tokens for one use from opening in another.
export function sealText(secret: string, purpose: string, text: string): string {
  const { aes, mac } = getKeys(secret, purpose);
  const nonce = createHmac("sha256", mac).update(text).digest().subarray(0, NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", aes, nonce);
  const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64url");
}

/** Null for a token that this secret did not seal for this purpose. */
export function openText(secret: string, purpose: string, token: string): string | null {
  const bytes = Buffer.from(token, "base64url");
  if (bytes.length <= NONCE_BYTES + TAG_BYTES) return null;
  // Base64 has spare bits and ignores stray characters; only the one exact spelling is a token.
  if (bytes.toString("base64url") !== token) return null;
  try {
    const nonce = bytes.subarray(0, NONCE_BYTES);
    const { aes } = getKeys(secret, purpose);
    const decipher = createDecipheriv("aes-256-gcm", aes, nonce, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    const body = bytes.subarray(NONCE_BYTES, -TAG_BYTES);
    return decipher.update(body, undefined, "utf8") + decipher.final("utf8");
  } catch {
    return null;
  }
}

const PURPOSE = "proxy";
const VERSION = 1;

export function sealLink(secret: string, link: ProxyLink): string {
  const { Referer = "", Origin = "", "User-Agent": userAgent = "" } = link.headers;
  const fields = [VERSION, link.route, link.url, Referer, Origin, userAgent, link.expires];
  return sealText(secret, PURPOSE, JSON.stringify(fields));
}

/** Null for a token that is wrong, too old or made for another route. */
export function openLink(
  secret: string,
  route: ProxyRoute,
  token: string,
  now = Date.now() / 1000,
): ProxyLink | null {
  const text = openText(secret, PURPOSE, token);
  if (text === null) return null;
  const [version, sealedRoute, url, referer, origin, userAgent, expires] = JSON.parse(text);
  if (version !== VERSION || sealedRoute !== route || !(expires > now)) return null;
  const headers: ProxyHeaders = {};
  if (referer) headers.Referer = referer;
  if (origin) headers.Origin = origin;
  if (userAgent) headers["User-Agent"] = userAgent;
  return { route, url, headers, expires };
}

const PATHS: Record<ProxyRoute, string> = {
  m3u8: "m3u8-proxy",
  ts: "ts-proxy",
  image: "image-proxy",
  dramabox: "dramabox-mp4",
};

export function buildProxyLink(
  proxyUrl: string,
  secret: string,
  route: ProxyRoute,
  url: string,
  headers: ProxyHeaders = {},
  { min, step } = LIFETIMES[route],
): string {
  const token = sealLink(secret, { route, url, headers, expires: linkExpiry(url, min, step) });
  return `${proxyUrl.replace(/\/+$/, "")}/${PATHS[route]}?t=${token}`;
}
