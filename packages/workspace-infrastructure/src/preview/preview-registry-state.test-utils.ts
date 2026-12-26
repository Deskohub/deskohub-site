// A synthetic Cloud Storage JSON API for the registry state store's tests:
// one in-memory bucket with generations, conditional uploads and deletes,
// and a log of every request. No network, no credentials.

import { recordedRequests } from "./request-history.test-utils.mjs";

export const syntheticToken = "synthetic-registry-state-token";

export interface SyntheticObject {
  text: string;
  generation: string;
}

export interface SyntheticCall {
  readonly method: string;
  readonly url: URL;
  readonly init: RequestInit;
}

type Intercept = (
  call: SyntheticCall
) => Response | undefined | Promise<Response | undefined>;

const storage = "https://storage.googleapis.com/storage/v1/b/";
const upload = "https://storage.googleapis.com/upload/storage/v1/b/";

/** Any JSON body the synthetic API answers, well-formed or not. */
export interface SyntheticBody {
  readonly items?: ReadonlyArray<{
    readonly name: string;
    readonly generation: string;
    readonly size?: string;
  }>;
  readonly nextPageToken?: string;
  readonly prefixes?: ReadonlyArray<string>;
  readonly pad?: string;
  readonly error?: { readonly code: number; readonly message?: string };
  readonly bucket?: string;
  readonly name?: string;
  readonly generation?: string;
}

export const json = (status: number, body: SyntheticBody) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const googleError = (status: number, message: string) =>
  json(status, { error: { code: status, message } });

export interface SyntheticStorageOptions {
  /** Retain full request objects in `calls`. Defaults to `true`. */
  readonly recordCalls?: boolean;
}

/** One synthetic bucket and its request log. */
export const syntheticStorage = (
  bucket: string,
  options?: SyntheticStorageOptions
) => {
  const recordCalls = options?.recordCalls ?? true;
  const objects = new Map<string, SyntheticObject>();
  const calls: Array<SyntheticCall> | undefined = recordCalls ? [] : undefined;
  let nextGeneration = 1_700_000_000_000_000;
  let intercept: Intercept | undefined;

  const put = (name: string, text: string) => {
    nextGeneration += 1;
    const object = { text, generation: String(nextGeneration) };
    objects.set(name, object);
    return object;
  };

  const handle = (call: SyntheticCall): Response => {
    const { method, url } = call;
    const objectPath = `${storage}${encodeURIComponent(bucket)}/o`;
    const uploadPath = `${upload}${encodeURIComponent(bucket)}/o`;
    if (method === "GET" && `${url.origin}${url.pathname}` === objectPath) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const items = [...objects]
        .filter(([name]) => name.startsWith(prefix))
        // Cloud Storage lists in lexicographic order.
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, { generation }]) => ({ name, generation }));
      // Cloud Storage continues a listing past `maxResults`.
      const max = Number(url.searchParams.get("maxResults") ?? "1000");
      if (items.length > max) {
        return json(200, { items: items.slice(0, max), nextPageToken: "more" });
      }
      return json(200, items.length === 0 ? {} : { items });
    }
    if (method === "POST" && `${url.origin}${url.pathname}` === uploadPath) {
      const name = url.searchParams.get("name") ?? "";
      const match = url.searchParams.get("ifGenerationMatch");
      const existing = objects.get(name);
      if (match !== null && (existing?.generation ?? "0") !== match) {
        return googleError(412, `precondition failed for ${name}`);
      }
      const written = put(name, String(call.init.body));
      return json(200, { bucket, name, generation: written.generation });
    }
    if (url.pathname.startsWith(new URL(`${objectPath}/`).pathname)) {
      const name = decodeURIComponent(
        url.pathname.slice(new URL(`${objectPath}/`).pathname.length)
      );
      const object = objects.get(name);
      if (method === "GET") {
        const generation = url.searchParams.get("generation");
        if (
          !object ||
          (generation !== null && generation !== object.generation)
        ) {
          return googleError(404, `No such object: ${bucket}/${name}`);
        }
        return new Response(object.text, {
          status: 200,
          headers: { "x-goog-generation": object.generation },
        });
      }
      if (method === "DELETE") {
        if (!object)
          return googleError(404, `No such object: ${bucket}/${name}`);
        const match = url.searchParams.get("ifGenerationMatch");
        if (match !== null && match !== object.generation) {
          return googleError(412, `precondition failed for ${name}`);
        }
        objects.delete(name);
        return new Response(null, { status: 204 });
      }
    }
    return googleError(404, "The specified bucket does not exist.");
  };

  const request = async (input: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url: new URL(input), init };
    calls?.push(call);
    // Settle asynchronously without a timer delay, as a real transport does.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return (await intercept?.(call)) ?? handle(call);
  };

  return {
    objects,
    get calls() {
      return recordedRequests(calls);
    },
    request,
    put,
    /** Answer matching requests differently; return `undefined` to pass through. */
    intercept: (next: Intercept | undefined) => {
      intercept = next;
    },
  };
};

export type SyntheticStorage = ReturnType<typeof syntheticStorage>;
