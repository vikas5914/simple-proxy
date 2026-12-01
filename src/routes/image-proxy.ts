import { sendStream, setResponseHeaders } from "h3";
import { FETCH_TIMEOUT_MS } from "../utils/constants";
import { readLink } from "../utils/link";

// Image CDNs answer hotlink blocks and expired signatures with a 4xx that will not change on a
// retry. Passing that status on with a short TTL lets Cloudflare answer the repeats.
const UPSTREAM_REFUSAL_TTL_SECONDS = 600;

class UpstreamRefusal extends Error {
  constructor(readonly status: number) {
    super(`Failed to fetch image: ${status}`);
  }
}

export default defineEventHandler(async (event) => {
  // Handle CORS preflight requests
  if (isPreflightRequest(event)) return handleCors(event, {});

  const { url: decryptedUrl, headers } = readLink(event, "image");

  try {
    // Build Referer from the image URL's origin if not provided
    const imageUrl = new URL(decryptedUrl);
    const defaultReferer = imageUrl.origin + "/";

    const fetchHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Dest": "image",
      "Sec-Fetch-Mode": "no-cors",
      "Sec-Fetch-Site": "cross-site",
      Referer: defaultReferer,
      ...(headers as HeadersInit),
    };
    console.log(`[image-proxy] GET ${decryptedUrl}`);

    const response = await globalThis.fetch(decryptedUrl, {
      method: "GET",
      headers: fetchHeaders,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500) {
        throw new UpstreamRefusal(response.status);
      }
      throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}`);
    }

    const contentType = response.headers.get("content-type") || "image/jpeg";
    const upstreamCacheControl = response.headers.get("cache-control");
    const upstreamExpires = response.headers.get("expires");

    const responseHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "*",
    };

    if (upstreamCacheControl) {
      responseHeaders["Cache-Control"] = upstreamCacheControl;
    }

    if (upstreamExpires) {
      responseHeaders.Expires = upstreamExpires;
    }

    setResponseHeaders(event, responseHeaders);

    return sendStream(event, response.body as ReadableStream);
  } catch (error: any) {
    console.error(`[image-proxy] FAIL ${decryptedUrl || url}`, error.message);
    if (error instanceof UpstreamRefusal) {
      setResponseHeaders(event, {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": `public, max-age=${UPSTREAM_REFUSAL_TTL_SECONDS}`,
      });
      return sendError(
        event,
        createError({ statusCode: error.status, statusMessage: error.message }),
      );
    }
    return sendError(
      event,
      createError({
        statusCode: 500,
        statusMessage: error.message || "Error proxying image",
      }),
    );
  }
});
