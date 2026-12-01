import { setResponseHeaders } from "h3";
import { readLink } from "../utils/link";
import { isPromoRedirect } from "../utils/promo";
import { resumableSpan, resumingBody } from "../utils/resume";
import {
  fetchUpstream,
  idleGuarded,
  sendUpstreamError,
  streamToClient,
  UpstreamError,
} from "../utils/upstream";
import { getCachedSegment } from "./m3u8-proxy";

// Check if caching is enabled via environment variable (disabled by default)
const isCacheDisabled = () => process.env.ENABLE_CACHE !== "true";

// googlevideo throttles an open-ended request for most of a file (no Range, `bytes=0-`,
// `bytes=2097152-` of 14 MB) to below real-time speed, but sends bounded ranges at full speed.
const CHUNKED_HOSTS = ["googlevideo.com"];
const CHUNK_BYTES = 4 * 1024 * 1024;

function chunkBytesFor(url: string): number | null {
  const host = new URL(url).hostname;
  return CHUNKED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? CHUNK_BYTES : null;
}

// Open-ended ranges become one bounded chunk; the player asks for the next one itself.
function upstreamRange(range: string | undefined, chunkBytes: number | null): string | undefined {
  if (!chunkBytes) return range;
  if (!range) return `bytes=0-${chunkBytes - 1}`;
  const start = /^bytes=(\d+)-$/.exec(range.trim())?.[1];
  return start ? `bytes=${start}-${Number(start) + chunkBytes - 1}` : range;
}

export default defineEventHandler(async (event) => {
  // Handle CORS preflight requests
  if (isPreflightRequest(event)) return handleCors(event, {});

  if (process.env.DISABLE_M3U8 === "true") {
    return sendError(
      event,
      createError({
        statusCode: 404,
        statusMessage: "TS proxying is disabled",
      }),
    );
  }

  const { url: decryptedUrl, headers } = readLink(event, "ts");

  const range = getRequestHeader(event, "range");

  try {
    // Only check cache if caching is enabled; it holds whole segments, so it cannot answer a Range
    if (!isCacheDisabled() && !range) {
      const cachedSegment = getCachedSegment(decryptedUrl);

      if (cachedSegment) {
        setResponseHeaders(event, {
          "Content-Type": cachedSegment.headers["content-type"] || "video/mp2t",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Allow-Methods": "*",
          "Cache-Control": "public, max-age=3600", // Allow caching of TS segments
        });

        return cachedSegment.data;
      }
    }

    const chunkBytes = chunkBytesFor(decryptedUrl);
    const sentRange = upstreamRange(range, chunkBytes);
    const fetchHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:93.0) Gecko/20100101 Firefox/93.0",
      ...(sentRange ? { Range: sentRange } : {}),
      ...(headers as HeadersInit),
    };
    console.log(`[ts-proxy] GET ${decryptedUrl}${range ? ` ${range}` : ""}`);

    const { res: response, abort } = await fetchUpstream(decryptedUrl, fetchHeaders);

    if (!response.ok && response.status !== 416) {
      await response.body?.cancel();
      throw new UpstreamError(
        response.status,
        `Failed to fetch TS file: ${response.status} ${response.statusText}`,
      );
    }
    if (isPromoRedirect(response)) {
      await response.body?.cancel();
      throw new Error(`Upstream redirected to a promo clip: ${response.url}`);
    }
    if (!response.body) {
      throw new Error("Response body is empty");
    }

    // Some segment hosts disguise TS as images, so only trust a real media type (e.g. MP4).
    const upstreamType = response.headers.get("content-type") ?? "";
    setResponseHeaders(event, {
      "Content-Type": /^(video|audio)\//i.test(upstreamType) ? upstreamType : "video/mp2t",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "*",
      "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
      "Cache-Control": "public, max-age=3600", // Allow caching of TS segments
    });

    let body = idleGuarded(response.body, abort);
    const span = resumableSpan(response);
    // Cloudflare drops Range on cache misses and wants the whole file, also from a capped host.
    if (!range && response.status === 206 && span?.start === 0) {
      setResponseHeaders(event, {
        "Accept-Ranges": "bytes",
        "Content-Length": String(span.total),
      });
      const whole = { ...span, end: span.total - 1 };
      body = resumingBody(decryptedUrl, fetchHeaders, body, whole, chunkBytes);
      return await streamToClient(event, body, "ts-proxy");
    }

    // Relay partial responses as they are; the player asks for the next range itself.
    setResponseStatus(event, response.status);
    for (const name of ["Content-Range", "Accept-Ranges"]) {
      const value = response.headers.get(name);
      if (value) setResponseHeader(event, name, value);
    }
    const length = response.headers.get("content-length");
    if (length && !response.headers.has("content-encoding")) {
      setResponseHeader(event, "Content-Length", length);
    }

    if (span) body = resumingBody(decryptedUrl, fetchHeaders, body, span, chunkBytes);
    return await streamToClient(event, body, "ts-proxy");
  } catch (error) {
    console.error(`[ts-proxy] FAIL ${decryptedUrl}`, (error as Error).message);
    return sendUpstreamError(event, error);
  }
});
