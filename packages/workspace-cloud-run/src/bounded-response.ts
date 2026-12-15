export const cancelQuietly = (body: ReadableStream<Uint8Array> | null) => {
  try {
    body?.cancel().catch(() => undefined);
  } catch {
    // A locked or broken stream has nothing more to release.
  }
};

const nativeBody = Object.getOwnPropertyDescriptor(
  Response.prototype,
  "body"
)?.get;

/** The body through the native getter, ignoring any instance overrides. */
export const bodyOf = (
  response: Response
): ReadableStream<Uint8Array> | null => {
  try {
    return nativeBody ? Reflect.apply(nativeBody, response, []) : null;
  } catch {
    return null;
  }
};

/** Settles undefined once the signal aborts, so no await outlives it. */
export const whenAborted = (signal: AbortSignal) =>
  new Promise<undefined>((resolve) => {
    if (signal.aborted) resolve(undefined);
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });

/** At most `limit` bytes of the body as strict UTF-8, whatever it declares. */
export const readBoundedText = async (
  body: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal
) => {
  const reader = body.getReader();
  const stop = () => reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (
        !(value instanceof Uint8Array) ||
        !value.byteLength ||
        value.byteLength > limit - length
      )
        return undefined;
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes.subarray(0, length)
  );
};
