import { type ByteSource, fetchUpstream, idleGuarded } from "./upstream";

const STREAM_RETRIES = 3;

function parseContentRange(value: string | null) {
  const match = value?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
}

export type Span = { start: number; end: number; total: number };

/** The bytes a response stands for, when a break in its body can be asked for again by range. */
export function resumableSpan(res: Response): Span | null {
  if (res.status === 206) return parseContentRange(res.headers.get("content-range"));
  const length = Number(res.headers.get("content-length"));
  if (res.status !== 200 || !(length > 0) || res.headers.has("content-encoding")) return null;
  if (res.headers.get("accept-ranges") !== "bytes") return null;
  return { start: 0, end: length - 1, total: length };
}

/**
 * Sends `span` as one body. Some hosts cap every response (dramabox-stream sends 4 MiB per 206)
 * even when no Range was asked for, so the remaining ranges are fetched and sent on. A range that
 * fails in the middle is asked again from the first byte the client has not got.
 */
export function resumingBody(
  url: string,
  fetchHeaders: HeadersInit,
  first: ByteSource,
  span: Span,
  chunkBytes: number | null,
): ByteSource {
  let next = span.start;
  let retries = 0;
  let cancelled = false;
  let source: ByteSource | null = first;

  async function openFrom(start: number): Promise<ByteSource> {
    const end = chunkBytes ? Math.min(start + chunkBytes - 1, span.end) : span.end;
    const headers = new Headers(fetchHeaders);
    headers.set("Range", `bytes=${start}-${end}`);
    const { res, abort } = await fetchUpstream(url, headers);
    const part = parseContentRange(res.headers.get("content-range"));
    if (res.status !== 206 || !res.body || part?.start !== start || part.total !== span.total) {
      await res.body?.cancel();
      throw new Error(`Bad range from upstream: ${res.status} for bytes=${start}-${end}`);
    }
    return idleGuarded(res.body, abort);
  }

  return {
    async read() {
      while (!cancelled) {
        try {
          if (!source) {
            source = await openFrom(next);
            if (cancelled) await source.cancel();
            continue;
          }
          const { done, value } = await source.read();
          if (!done && value) {
            next += value.length;
            return { done: false, value };
          }
          if (next > span.end) break;
          source = null;
        } catch (error) {
          if (cancelled) break;
          if (++retries > STREAM_RETRIES) throw error;
          console.error(
            `[ts-proxy] retry at byte ${next}/${span.total}: ${(error as Error).message}`,
          );
          source?.cancel().catch(() => {});
          source = null;
        }
      }
      return { done: true };
    },
    async cancel() {
      cancelled = true;
      await source?.cancel();
    },
  };
}
