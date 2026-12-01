import type { H3Event } from "h3";
import { decryptUrl, getSecret } from "./encryption";
import { buildProxyLink, openLink, type ProxyHeaders, type ProxyRoute } from "./proxy-link";

const secret = process.env.URL_ENCRYPTION_KEY ?? "";

// Old links (`?url=` with AES-CBC, and headers that anyone could change) work until the caches that
// hold them are empty. "all", then "images" once no stream link is left, then "none".
const oldLinks = process.env.OLD_LINKS ?? "all";

function acceptsOld(route: ProxyRoute): boolean {
  return oldLinks === "all" || (oldLinks === "images" && route === "image");
}

// Cloudflare caches everything on this host, and a refusal must not outlive its cause.
function refuse(event: H3Event, statusCode: number, statusMessage: string): never {
  setResponseHeaders(event, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
  throw createError({ statusCode, statusMessage });
}

/** The upstream URL and headers of this request's link. Throws the response when it has none. */
export function readLink(
  event: H3Event,
  route: ProxyRoute,
): { url: string; headers: ProxyHeaders } {
  if (!secret) refuse(event, 500, "URL encryption key is required");
  const { t: token, url: oldUrl, headers: oldHeaders } = getQuery(event);

  if (typeof token === "string") {
    const link = openLink(secret, route, token);
    if (!link) refuse(event, 403, "Bad or expired link");
    return link;
  }

  if (typeof oldUrl !== "string" || !oldUrl) refuse(event, 400, "A link token is required");
  if (!acceptsOld(route)) refuse(event, 403, "Bad or expired link");
  console.log(`[old-link] ${route}`);
  let url: string;
  try {
    url = decryptUrl(oldUrl, getSecret(secret));
  } catch {
    refuse(event, 400, "Invalid URL format");
  }
  try {
    return { url, headers: typeof oldHeaders === "string" ? JSON.parse(oldHeaders) : {} };
  } catch {
    refuse(event, 400, "Invalid headers format");
  }
}

export function makeLink(
  baseUrl: string,
  route: ProxyRoute,
  url: string,
  headers: ProxyHeaders,
): string {
  return buildProxyLink(baseUrl, secret, route, url, headers);
}
