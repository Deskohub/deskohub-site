import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { storageAdapter } from "@better-auth/expo/client";
import { testEmailAddress } from "@deskohub/test-email";
import { Semaphore } from "effect";
import { Platform } from "react-native";
import {
  type MemorySecureStore,
  makeMemorySecureStore,
} from "./memory-secure-store";
import { createNativeAuthClient, moveSession } from "./native-auth-client";

const appManifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8")
) as { readonly dependencies: Readonly<Record<string, string>> };

describe("native auth client packaging", () => {
  // The Expo plugin's online manager imports `expo-network` the first time a
  // client's session atom mounts, which every session read does. Metro fails
  // that import synchronously when the package is missing, so each sign-in
  // client's session read failed on a device and every reauthentication
  // ended as "unavailable". Bun's import rejects instead, which the plugin
  // catches, so only the packaging shows the failure here.
  test("bundles the network module the Expo auth plugin loads", () => {
    expect(appManifest.dependencies).toHaveProperty("expo-network");
    const plugin = dirname(
      Bun.resolveSync("@better-auth/expo/package.json", import.meta.dir)
    );
    expect(() => Bun.resolveSync("expo-network", plugin)).not.toThrow();
  });
});

const origin = "https://workspace.deskohub.cz";
const cookieKey = "deskohub_cookie";
const cacheKey = "deskohub_session_data";
const sessionCookie = "__Secure-better-auth.session_token";

const cookieRecord = (
  cookies: Readonly<Record<string, string>>,
  expires = new Date(Date.now() + 60_000)
) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(cookies).map(([name, value]) => [
        name,
        { value, expires: expires.toISOString() },
      ])
    )
  );

const answerFor = (id: string) => ({
  session: {
    id: `session-${id}`,
    userId: id,
    token: `token-${id}`,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
  user: { id, email: testEmailAddress(id) },
});

interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly cookie: string | null;
}

const until = async (done: () => boolean) => {
  const deadline = Date.now() + 5000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await Bun.sleep(1);
  }
};

/** A Workspace that never answers, as behind a stalled connection. */
const stalled = () => new Promise<Response>(() => undefined);

const launch = (
  store: MemorySecureStore = makeMemorySecureStore(),
  answer: (request: Request) => Promise<Response> | Response = stalled
) => {
  const sent: Array<SentRequest> = [];
  const client = createNativeAuthClient({
    origin,
    storage: store,
    sessionWriteLock: Semaphore.makeUnsafe(1),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      request.signal.throwIfAborted();
      sent.push({
        method: request.method,
        path: new URL(request.url).pathname,
        cookie: request.headers.get("cookie"),
      });
      return answer(request);
    },
  });
  const session = client.$store.atoms.session;
  if (session === undefined) throw new Error("The client has no session store");
  return { client, sent, session, store };
};

const sessionRead = (cookie: string | null): SentRequest => ({
  method: "GET",
  path: "/api/auth/get-session",
  cookie,
});

/** Calls `use` once `store` has read the cookie record `count` times. */
const afterCookieReads = (
  store: MemorySecureStore,
  count: number,
  use: () => Promise<void> | void
) => {
  const read = store.getItemAsync;
  let reads = 0;
  store.getItemAsync = async (key) => {
    const value = await read(key);
    if (key === cookieKey) {
      reads += 1;
      if (reads === count) await use();
    }
    return value;
  };
};

describe("restoring the session of an app that stored none", () => {
  const leave: Array<() => void> = [];
  const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  afterEach(() => {
    for (const stop of leave.splice(0)) stop();
    if (realWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else Object.defineProperty(globalThis, "window", realWindow);
  });

  test("a clean install settles as signed out while the server stalls", async () => {
    // Better Auth reads the session on mount only where `window` exists, as
    // it does in React Native.
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: globalThis,
    });
    const { sent, session } = launch();
    leave.push(session.listen(() => undefined));
    expect(session.get().isPending).toBe(true);

    await until(() => !session.get().isPending);

    expect(session.get()).toMatchObject({
      data: null,
      error: null,
      isRefetching: false,
    });
    expect(sent).toEqual([]);
  });

  test.each([
    ["nothing", null],
    ["the record a sign-out leaves", "{}"],
    [
      "only a cookie that isn't the session's",
      cookieRecord({ "__Secure-better-auth.better-auth-passkey": "c" }),
    ],
  ])("%s stored needs no request", async (_, record) => {
    const store = makeMemorySecureStore();
    if (record !== null) store.values.set(cookieKey, record);
    const { client, sent } = launch(store);
    const succeeded: Array<unknown> = [];

    const result = await client.getSession({
      fetchOptions: { onSuccess: ({ data }) => void succeeded.push(data) },
    });

    expect(result).toEqual({ data: null, error: null });
    expect(succeeded).toEqual([null]);
    expect(sent).toEqual([]);
    expect(store.values.get(cookieKey) ?? null).toBe(record);
  });

  test("a cached session whose cookie is gone is dropped", async () => {
    const store = makeMemorySecureStore();
    store.values.set(cookieKey, "{}");
    store.values.set(cacheKey, JSON.stringify(answerFor("ada")));
    const { sent, session } = launch(store);

    await session.get().refetch();

    expect(session.get()).toMatchObject({ data: null, error: null });
    expect(store.values.get(cacheKey)).toBe("null");
    expect(sent).toEqual([]);
  });

  test("every later read asks the storage again", async () => {
    const { client, sent, session, store } = launch(undefined, () =>
      Response.json(answerFor("ada"))
    );
    await session.get().refetch();
    expect(session.get().data).toBeNull();

    store.values.set(cookieKey, cookieRecord({ [sessionCookie]: "ada" }));
    await session.get().refetch();

    expect(session.get().data?.user.id).toBe("ada");
    expect((await client.getSession()).data?.user.id).toBe("ada");
    expect(sent).toEqual([
      sessionRead(`${sessionCookie}=ada`),
      sessionRead(`${sessionCookie}=ada`),
    ]);
  });
});

describe("a session read that the storage can't settle", () => {
  test("a stored session is still confirmed by the server", async () => {
    const store = makeMemorySecureStore();
    store.values.set(cookieKey, cookieRecord({ [sessionCookie]: "ada" }));
    const { client, sent } = launch(store, () =>
      Response.json(answerFor("ada"))
    );

    expect((await client.getSession()).data?.user.id).toBe("ada");
    expect(sent).toEqual([sessionRead(`${sessionCookie}=ada`)]);
  });

  test.each([
    ["an unparsable record", "{"],
    ["a record of another shape", '["x"]'],
    ["a record with an unknown cookie shape", '{"a":1}'],
    ["a record cleared for a chunked write", ""],
    [
      "a session cookie this device thinks expired",
      cookieRecord({ [sessionCookie]: "ada" }, new Date(0)),
    ],
    [
      "a cached session cookie alone",
      cookieRecord({ "__Secure-better-auth.session_data": "ada" }, new Date(0)),
    ],
  ])("%s leaves the answer to the server", async (_, record) => {
    const store = makeMemorySecureStore();
    store.values.set(cookieKey, record);
    const { client, sent } = launch(store, () => Response.json(null));

    expect(await client.getSession()).toEqual({ data: null, error: null });
    expect(sent.map(({ path }) => path)).toEqual(["/api/auth/get-session"]);
  });

  test("a chunked record is sent whole, or left to the server without a chunk", async () => {
    const store = makeMemorySecureStore();
    const long = "a".repeat(4000);
    await storageAdapter(store).setItemAsync(
      cookieKey,
      cookieRecord({ [sessionCookie]: long })
    );
    const { client, sent } = launch(store, () => Response.json(null));

    await client.getSession();
    // The server's answer names no session but expires no cookie either.
    expect(store.values.delete(`${cookieKey}.1`)).toBe(true);
    await client.getSession();

    expect(sent).toEqual([
      sessionRead(`${sessionCookie}=${long}`),
      sessionRead(null),
    ]);
  });

  test("a failed read stays a failure and sends nothing", async () => {
    const store = makeMemorySecureStore();
    const failure = new Error("Could not decrypt");
    store.getItemAsync = () => Promise.reject(failure);
    const { client, sent, session } = launch(store);

    await expect(client.getSession()).rejects.toBe(failure);
    await session.get().refetch();

    expect(session.get()).toMatchObject({ data: null, error: failure });
    expect(sent).toEqual([]);
  });

  test("a read that fails after the request was built leaves the answer to the server", async () => {
    const store = makeMemorySecureStore();
    afterCookieReads(store, 2, () => {
      throw new Error("Could not decrypt");
    });
    const { client, sent } = launch(store, () => Response.json(null));

    expect(await client.getSession()).toEqual({ data: null, error: null });
    expect(sent).toEqual([sessionRead(null)]);
  });

  test("a caller's own credentials are sent", async () => {
    const { client, sent } = launch(undefined, () =>
      Response.json(answerFor("ada"))
    );

    await client.getSession({
      fetchOptions: { headers: { cookie: `${sessionCookie}=ada` } },
    });
    await client.getSession({
      fetchOptions: { headers: { authorization: "Bearer ada" } },
    });

    expect(sent).toEqual([
      sessionRead(`${sessionCookie}=ada`),
      sessionRead(null),
    ]);
  });

  test("on the web, where the browser keeps the cookies, every read is sent", async () => {
    const platform = Platform.OS;
    Platform.OS = "web";
    try {
      const { client, sent } = launch(undefined, () =>
        Response.json(answerFor("ada"))
      );

      expect((await client.getSession()).data?.user.id).toBe("ada");
      expect(sent).toEqual([sessionRead(null)]);
    } finally {
      Platform.OS = platform;
    }
  });

  test("other requests are sent without a session", async () => {
    const { client, sent } = launch(undefined, () =>
      Response.json({ status: true })
    );

    await client.$fetch("/native-handoff/exchange", {
      method: "POST",
      body: {},
    });
    await client.$fetch("/get-session", { method: "POST" });

    expect(sent.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/api/auth/native-handoff/exchange"],
      ["POST", "/api/auth/get-session"],
    ]);
  });

  test("a read called off while the storage answers fails as aborted", async () => {
    const store = makeMemorySecureStore();
    const abort = new AbortController();
    afterCookieReads(store, 2, () => abort.abort());
    const { client, sent } = launch(store);

    await expect(
      client.getSession({ fetchOptions: { signal: abort.signal } })
    ).rejects.toThrow("aborted");
    expect(sent).toEqual([]);
  });
});

describe("a sign-in stored while a signed-out read runs", () => {
  // The Expo plugin reads the cookie for the request, then the client
  // confirms the record, then the answer is compared with it to be stored.
  test.each([1, 2, 3])(
    "after cookie read %i keeps the new session",
    async (cookieReads) => {
      const store = makeMemorySecureStore();
      const signedIn = makeMemorySecureStore();
      signedIn.values.set(cookieKey, cookieRecord({ [sessionCookie]: "bob" }));
      signedIn.values.set(cacheKey, JSON.stringify(answerFor("bob")));
      const { client, sent, session } = launch(store, (request) =>
        Response.json(request.headers.has("cookie") ? answerFor("bob") : null)
      );
      // Better Auth reads again on the signal while its store is mounted.
      const stop = session.listen(() => undefined);
      afterCookieReads(store, cookieReads, async () => {
        await moveSession(signedIn, store);
        client.$store.notify("$sessionSignal");
      });

      await session.get().refetch();
      await until(() => session.get().data !== null);
      stop();

      expect(session.get().data?.user.id).toBe("bob");
      expect(store.values.get(cookieKey)).toBe(
        signedIn.values.get(cookieKey) ?? ""
      );
      expect(JSON.parse(store.values.get(cacheKey) ?? "null")?.user?.id).toBe(
        "bob"
      );
      expect(sent.at(-1)).toEqual(sessionRead(`${sessionCookie}=bob`));
    }
  );
});
