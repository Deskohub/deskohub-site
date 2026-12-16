import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewSandboxProject as project,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { previewFoundationIdentities } from "./preview-foundation-identities";
import { previewFoundationProvider } from "./preview-foundation-provider";
import { previewFoundationQueues } from "./preview-foundation-queues";
import { syntheticToken } from "./preview-registry-state.test-utils";

const prNumber = 1878;
const [api, worker] = previewFoundationIdentities(prNumber);
const [queue] = previewFoundationQueues(prNumber);
if (!api || !worker || !queue) throw new Error("Missing foundation fixture");
const absent = () =>
  Response.json(
    {
      error: {
        code: 404,
        status: "NOT_FOUND",
        message: "private-provider-details",
      },
    },
    { status: 404 }
  );
const queued = {
  ...queue.body,
  state: "RUNNING",
  rateLimits: { maxDispatchesPerSecond: 500, maxConcurrentDispatches: 1000 },
};
const account = {
  name: api.readUrl.split("/v1/")[1],
  projectId: project,
  uniqueId: "123456789012345678901",
  email: api.readUrl.split("/").at(-1),
  description:
    "[alchemy alchemy-stack=deskohubworkspacepreviewenvironment alchemy-stage=wp-a272a6-1878 alchemy-id=previewenvironmentaccountapi]",
};
const requestFor = (
  url: string,
  body?: (typeof api)["body"],
  method = body ? "POST" : "GET"
) =>
  new Request(url, {
    method,
    headers: { authorization: `Bearer ${syntheticToken}` },
    body: body ? JSON.stringify(body) : undefined,
  });
const createApi = () => requestFor(api.createUrl, api.body);
const readApi = () => requestFor(api.readUrl);
const denied = async (result: Promise<Response>) => {
  const message = await result.then(
    () => "unexpected success",
    (cause: Error) => cause.message
  );
  expect(message).toBe("Preview foundation request refused");
};
const controller = (
  options: {
    readonly authorize?: (logicalId: string) => Promise<boolean>;
    readonly reply?: (n: number) => Response | Promise<Response>;
  } = {}
) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const asked: string[] = [];
  const instance = previewFoundationProvider({
    prNumber,
    accessToken: Redacted.make(syntheticToken),
    authorize: async (logicalId) => {
      asked.push(logicalId);
      return options.authorize ? options.authorize(logicalId) : true;
    },
    request: async (url, init) => {
      calls.push({ url, init });
      if (options.reply) return options.reply(calls.length);
      return calls.length <= 2 ? absent() : Response.json(account);
    },
  });
  if (!instance) throw new Error("No foundation provider");
  const send = (request: Request) => instance.fetch(request);
  const ready = async () => {
    for (const n of [1, 2]) {
      const result = await send(readApi());
      expect(result.status).toBe(404);
      expect(await result.text()).not.toContain("private-provider-details");
      expect(calls.length).toBe(n);
    }
  };
  return { calls, asked, send, ready, confirmed: instance.confirmed };
};

describe("preview foundation provider", () => {
  test("matches each request to the exact declared resource, requiring a fresh permission only at creation", async () => {
    const mock = controller();
    await mock.ready();
    expect(mock.asked).toEqual([]);
    expect((await mock.send(createApi())).status).toBe(200);
    expect((await mock.send(readApi())).status).toBe(200);
    expect(mock.calls.map(({ url, init }) => [url, init.method])).toEqual([
      [api.readUrl, "GET"],
      [api.readUrl, "GET"],
      [api.createUrl, "POST"],
      [api.readUrl, "GET"],
    ]);
    expect(mock.asked).toEqual([previewAccountLogicalIds.api]);
    expect(mock.calls[2]?.init.body).toBe(JSON.stringify(api.body));
    for (const { init } of mock.calls) {
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(
        new Headers(init.headers).get("authorization") ===
          `Bearer ${syntheticToken}`
      ).toBe(true);
    }
    expect(mock.confirmed()).toBeUndefined();
    await denied(mock.send(createApi()));
    expect(mock.calls).toHaveLength(4);
  });

  test("cannot treat a sibling queue or account sharing a create endpoint as the checked target", async () => {
    const mock = controller();
    await mock.ready();
    await denied(mock.send(requestFor(worker.createUrl, worker.body)));
    await denied(mock.send(createApi()));
    expect(mock.asked).toBeEmpty();
    const other = controller({
      reply: (i) => (i <= 2 ? absent() : Response.json(queued)),
    });
    await other.send(requestFor(queue.readUrl));
    await other.send(requestFor(queue.readUrl));
    const [foreign] = previewFoundationQueues(prNumber + 1);
    await denied(other.send(requestFor(queue.createUrl, foreign?.body)));
    expect(other.asked).toBeEmpty();
    expect(other.calls).toHaveLength(2);
  });

  test("does not adopt any existing account, including one with matching ownership markers", async () => {
    for (const reply of [
      () => Response.json(account),
      () => new Response(null, { status: 404 }),
      () =>
        Response.json(
          { error: { code: 404, status: "NOT_FOUND" } },
          { status: 403 }
        ),
      () => Response.redirect(api.readUrl),
      () => Response.json({ pad: "x".repeat(65536) }),
    ]) {
      const mock = controller({ reply });
      await denied(mock.send(readApi()));
      await denied(mock.send(readApi()));
      expect(mock.calls).toHaveLength(1);
      expect(mock.asked).toBeEmpty();
    }
  });

  test("refuses a conflict, ambiguous POST or drifting readback without retry or repair", async () => {
    for (const fault of [
      () =>
        Response.json(
          { error: { code: 409, status: "ALREADY_EXISTS" } },
          { status: 409 }
        ),
      () => Response.json({ error: {} }, { status: 503 }),
      () => {
        throw new Error("private-provider-details");
      },
      () => Response.json({ ...account, disabled: true }),
      () => Response.json({ ...account, extra: true }),
    ]) {
      const mock = controller({ reply: (n) => (n <= 2 ? absent() : fault()) });
      await mock.ready();
      await denied(mock.send(createApi()));
      await denied(mock.send(readApi()));
      expect(mock.calls).toHaveLength(3);
      expect(mock.asked).toHaveLength(1);
    }
    const changed = controller({
      reply: (n) =>
        n <= 2
          ? absent()
          : Response.json(
              n === 3
                ? account
                : { ...account, uniqueId: "222222222222222222222" }
            ),
    });
    await changed.ready();
    await changed.send(createApi());
    await denied(changed.send(readApi()));
    await denied(changed.send(requestFor(api.readUrl, {}, "PATCH")));
    expect(changed.calls).toHaveLength(4);
  });

  test("requires both absence reads and an exact POST after them", async () => {
    const once = controller();
    expect((await once.send(readApi())).status).toBe(404);
    await denied(once.send(createApi()));
    expect(once.asked).toBeEmpty();
    expect(once.calls).toHaveLength(1);
    for (const method of ["PUT", "PATCH"]) {
      const mock = controller();
      await mock.ready();
      await denied(mock.send(requestFor(api.createUrl, api.body, method)));
      expect(mock.asked).toBeEmpty();
      expect(mock.calls).toHaveLength(2);
    }
  });

  test("even an exact policy request needs its verified parent", async () => {
    const invoker = previewFoundationIdentities(prNumber).find(
      (entry) => entry.logicalId === previewAccountLogicalIds["tasks-invoker"]
    );
    if (!invoker) throw new Error("Missing invoker");
    const policy = () =>
      requestFor(
        `${invoker.readUrl}:getIamPolicy?options.requestedPolicyVersion=3`,
        undefined,
        "POST"
      );
    for (const pendingReadback of [false, true]) {
      const mock = controller({
        reply: (n) =>
          n <= 2
            ? absent()
            : Response.json({
                ...account,
                name: invoker.readUrl.split("/v1/")[1],
                email: invoker.readUrl.split("/").at(-1),
                description: account.description.replace(
                  "accountapi",
                  "accounttasksinvoker"
                ),
              }),
      });
      if (pendingReadback) {
        for (const n of [1, 2]) {
          expect((await mock.send(requestFor(invoker.readUrl))).status).toBe(
            404
          );
          expect(mock.calls).toHaveLength(n);
        }
        expect(
          (await mock.send(requestFor(invoker.createUrl, invoker.body))).status
        ).toBe(200);
      }
      await denied(mock.send(policy()));
      expect(mock.calls).toHaveLength(pendingReadback ? 3 : 0);
    }
  });

  test("only the prescribed reads and creates are permitted", async () => {
    for (const call of [
      createApi(),
      new Request(api.readUrl),
      requestFor(`${api.readUrl}?alt=json`),
      requestFor(`${api.readUrl}#side`),
      requestFor(api.readUrl.replace(project, "another-project")),
      requestFor(`${api.readUrl}/keys`, {}),
      requestFor(api.readUrl, undefined, "DELETE"),
      requestFor(`${api.readUrl}:setIamPolicy`, { policy: {} }),
      requestFor(`${api.readUrl}:getIamPolicy`, {}),
      requestFor(api.readUrl, {}, "PATCH"),
      requestFor(api.createUrl, { ...api.body, name: "extra" }),
      requestFor("https://storage.googleapis.com/storage/v1/b"),
      requestFor("https://run.googleapis.com/v2/projects"),
      requestFor(
        "https://secretmanager.googleapis.com/v1/projects/" +
          project +
          "/secrets/" +
          previewDatabaseSecretLogicalIds.secret +
          ":addVersion",
        {}
      ),
    ]) {
      const mock = controller();
      await denied(mock.send(call));
      await denied(mock.send(readApi()));
      expect(mock.calls).toBeEmpty();
    }
  });

  test("no mutation can start after permission loss or a duplicate request", async () => {
    for (const authorize of [
      async () => false,
      async () => Promise.reject(new Error("private-provider-details")),
    ]) {
      const mock = controller({ authorize });
      await mock.ready();
      await denied(mock.send(createApi()));
      expect(mock.calls).toHaveLength(2);
    }
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const mock = controller({
      authorize: () => {
        started.resolve();
        return gate.promise;
      },
    });
    await mock.ready();
    const response = mock.send(createApi());
    await started.promise;
    await denied(mock.send(createApi()));
    gate.resolve(true);
    await denied(response);
    expect(mock.calls).toHaveLength(2);
    expect(mock.asked).toHaveLength(1);
  });

  test("different resources can be in flight, but a failure blocks any write still waiting for permission", async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const mock = controller({
      authorize: () => {
        started.resolve();
        return gate.promise;
      },
      reply: (n) => (n <= 2 ? absent() : Response.json(account)),
    });
    await mock.ready();
    const pending = mock.send(createApi());
    await started.promise;
    await denied(mock.send(requestFor(queue.readUrl)));
    gate.resolve(true);
    await denied(pending);
    expect(mock.calls).toHaveLength(3);
  });
});

test("an aborted permission check cannot be followed by a late create", async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  const mock = controller({
    authorize: () => {
      started.resolve();
      return gate.promise;
    },
  });
  await mock.ready();
  const controllerSignal = new AbortController();
  const pending = mock.send(
    new Request(createApi(), { signal: controllerSignal.signal })
  );
  await started.promise;
  controllerSignal.abort();
  await denied(pending);
  gate.resolve(true);
  await denied(mock.send(createApi()));
  expect(mock.calls).toHaveLength(2);
});
