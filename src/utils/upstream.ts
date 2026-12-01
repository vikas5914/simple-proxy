import type { H3Event } from "h3";
import { FETCH_TIMEOUT_MS } from "./constants";

/** A status from upstream that the client must see. */
export class UpstreamError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// A kept-alive connection can close just as a request goes out on it.
function isStaleConnection(error: unknown): boolean {
  // Bun puts the code on the error itself, Node on its cause.
  const { code, cause } = error as { code?: string; cause?: { code?: string } };
  return ["UND_ERR_SOCKET", "ECONNRESET"].includes(code ?? cause?.code ?? "");
}

export async function fetchRetrying(url: string, init: RequestInit): Promise<Response> {
  try {
    return await globalThis.fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted || !isStaleConnection(error)) throw error;
    return globalThis.fetch(url, init);
  }
}

// FETCH_TIMEOUT_MS covers the wait for headers only. A 4 MiB body from a cold host can take
// longer than that, and a timeout on the whole body cut such streams in the middle.
export async function fetchUpstream(url: string, headers: HeadersInit) {
  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new Error(`No answer within ${FETCH_TIMEOUT_MS} ms`)),
    FETCH_TIMEOUT_MS,
  );
  try {
    const res = await fetchRetrying(url, { method: "GET", headers, signal: abort.signal });
    return { res, abort };
  } finally {
    clearTimeout(timer);
  }
}

// A plain reader in place of a wrapped ReadableStream: every wrapper costs CPU on each chunk.
export type ByteSource = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
};

const BODY_IDLE_MS = 15_000;

// Ends a body that stops sending data, so a stalled upstream cannot hold a client forever.
export function idleGuarded(body: ReadableStream<Uint8Array>, abort: AbortController): ByteSource {
  const reader = body.getReader();
  return {
    async read() {
      const timer = setTimeout(
        () => abort.abort(new Error(`Upstream sent nothing for ${BODY_IDLE_MS} ms`)),
        BODY_IDLE_MS,
      );
      try {
        return await reader.read();
      } finally {
        clearTimeout(timer);
      }
    },
    async cancel() {
      abort.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

/**
 * Sends a body at the client's speed and cancels it when the client leaves. h3's sendStream does
 * neither: it buffers the whole body in memory and keeps reading for a client that is gone.
 * Throws only while an error response is still possible.
 */
export async function streamToClient(
  event: H3Event,
  source: ByteSource,
  label: string,
): Promise<void> {
  const res = event.node.res;
  let wake: (() => void) | undefined;
  const onDrain = () => wake?.();
  const onClose = () => {
    wake?.();
    source.cancel().catch(() => {});
  };
  res.on("drain", onDrain);
  res.on("close", onClose);
  try {
    if (res.destroyed) onClose();
    if (event.method === "HEAD") {
      source.cancel().catch(() => {});
      res.end();
      return;
    }
    for (;;) {
      const { done, value } = await source.read();
      if (res.destroyed) return;
      if (done) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
    }
    res.end();
  } catch (error) {
    if (res.destroyed) return;
    source.cancel().catch(() => {});
    if (!res.headersSent) throw error;
    // Dropping the connection tells the player to ask again; a normal end would look complete.
    console.error(`[${label}] FAIL stream broke: ${(error as Error).message}`);
    res.destroy();
  } finally {
    res.off("drain", onDrain);
    res.off("close", onClose);
    if (res.destroyed) event._handled = true;
  }
}

/**
 * hls.js never retries a response without CORS headers or a 4xx. So a refusal from upstream keeps
 * its 4xx, and everything that can pass becomes a 500. Cloudflare replaces 502 and 504 bodies.
 */
export function sendUpstreamError(event: H3Event, error: unknown, cacheControl = "no-store") {
  const refused = error instanceof UpstreamError && error.status >= 400 && error.status < 500;
  const status = refused ? error.status : 500;
  if (event.node.res.headersSent || event.node.res.destroyed) {
    event._handled = true;
    return;
  }
  for (const name of ["Content-Length", "Content-Range", "Accept-Ranges", "Expires"]) {
    removeResponseHeader(event, name);
  }
  setResponseHeaders(event, {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": cacheControl,
  });
  const message = error instanceof Error ? error.message : "Error proxying the request";
  return sendError(event, createError({ statusCode: status, statusMessage: message }));
}
