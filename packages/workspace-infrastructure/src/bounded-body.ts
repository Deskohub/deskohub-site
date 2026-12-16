/** Buffer at most limit bytes. Stop the underlying read on overflow or cancellation. */
export const readBoundedBody = async (
  message: Request | Response,
  limit: number,
  signal: AbortSignal
) => {
  const { body, headers } = message;
  const length = headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    void body?.cancel().catch(() => undefined);
    throw new Error("Body exceeds limit");
  }
  signal.throwIfAborted();
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        stop();
        throw new Error("Body exceeds limit");
      }
      if (value.byteLength > 0) chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};
