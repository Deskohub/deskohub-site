// Both protected Node readers and the Alchemy adapters must agree on the
// provider's credentials, object generations and bounded response bodies.
export const accessTokenPattern = /^[A-Za-z0-9._~+/=-]{1,4096}$/;
export const generationPattern = /^[1-9][0-9]{0,19}$/;

const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * An IAM policy's etag must encode at least one byte using canonical
 * standard base64. Secret version etags have a different contract.
 * @param {unknown} etag
 * @returns {etag is string}
 */
export const isIamPolicyEtag = (etag) => {
  if (typeof etag !== "string" || etag.length > 256 || !base64Pattern.test(etag)) return false;
  const bytes = Buffer.from(etag, "base64");
  return bytes.length > 0 && bytes.toString("base64") === etag;
};

/**
 * Read at most limit bytes and cancel the stream on overflow or interruption.
 * @param {Request | Response} message
 * @param {number} limit
 * @param {AbortSignal} [signal]
 */
export const readBoundedBody = async (message, limit, signal) => {
  const { body, headers } = message;
  const length = headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    void body?.cancel().catch(() => undefined);
    throw new Error("Body exceeds limit");
  }
  if (signal?.aborted) {
    void body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
  }
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", stop, { once: true });
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        stop();
        throw new Error("Body exceeds limit");
      }
      if (value.byteLength > 0) chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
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

/**
 * Settle with no value if the signal fires before the provider replies,
 * even when a transport ignores cancellation. A late reply cannot recover it.
 * @template Value
 * @param {Promise<Value>} work
 * @param {AbortSignal} signal
 * @returns {Promise<Value | undefined>}
 */
export const untilAborted = (work, signal) =>
  new Promise((resolve) => {
    const abort = () => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, abort).finally(() => signal.removeEventListener("abort", abort));
  });
