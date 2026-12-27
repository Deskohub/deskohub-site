import { describe, expect, test } from "bun:test";
import { previewSandboxProject } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import {
  type PreviewDeploymentContainerRequest,
  previewDeploymentContainerProvider,
} from "./preview-deployment-container";
import {
  type Answer,
  container,
  containerOf,
  createTime,
  deploymentId,
  liveSecret,
  notFoundText,
  planRead,
  prNumber,
  reconcile,
  type SecretAnswer,
  type Sent,
  syntheticGoogle,
  token,
} from "./preview-deployment-container.test-utils";

runOnRealClock();

const inputOf = (
  request: PreviewDeploymentContainerRequest["request"],
  authorize: PreviewDeploymentContainerRequest["authorize"]
): PreviewDeploymentContainerRequest => ({
  prNumber,
  deploymentId,
  accessToken: Redacted.make(token),
  request,
  authorize,
});

const setup = (
  options: Parameters<typeof syntheticGoogle>[0] & {
    readonly allowed?: (id: string) => Promise<boolean>;
  } = {}
) => {
  const google = syntheticGoogle(options);
  const asked: string[] = [];
  const provider = previewDeploymentContainerProvider(
    inputOf(google.request, async (id) => {
      asked.push(id);
      return options.allowed ? options.allowed(id) : true;
    })
  );
  if (!provider) throw new Error("expected a provider");
  const send = (url: string, init: RequestInit = {}) =>
    provider.fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...init.headers },
    });
  /** The first deploy: the plan read, then the apply. */
  const deploy = async () => {
    const plan = await planRead(provider.fetch);
    const apply = await reconcile(provider.fetch);
    return plan.ok && apply.ok;
  };
  return { google, asked, provider, send, deploy };
};

const read: Sent = { method: "GET", url: container.readUrl, body: "" };
const create: Sent = {
  method: "POST",
  url: container.createUrl,
  body: JSON.stringify({
    replication: {
      userManaged: { replicas: [{ location: "europe-west1" }] },
    },
    labels: container.labels,
  }),
};

const answerAt =
  (position: number, answer: Answer) => (_: Sent, index: number) =>
    index === position ? answer : undefined;
type GoogleBody =
  | ReturnType<typeof liveSecret>
  | { readonly error: { readonly code: number } };
const json = (status: number, body: GoogleBody): Answer => ({
  status,
  text: JSON.stringify(body),
});

describe("previewDeploymentContainerProvider", () => {
  test("creates the one empty container with the installed provider's exact requests", async () => {
    const { google, asked, provider, deploy } = setup();
    expect(provider.planned()).toBe(false);
    expect(provider.confirmed()).toBeUndefined();
    expect(await deploy()).toBe(true);
    expect(google.log).toEqual([read, read, create, read]);
    expect(asked).toEqual([container.logicalId]);
    expect(provider.confirmed()).toEqual({
      logicalId: container.logicalId,
      secretId: container.secretId,
      createTime,
    });
  });

  test("labels the container for the record stack, its PR stage and its logical ID", () => {
    expect(container.logicalId).toMatch(/^PreviewRecord[0-9a-f]{40}$/);
    expect(JSON.parse(create.body).labels).toEqual({
      "alchemy-stack": "deskohubworkspacepreviewrecord",
      "alchemy-stage": container.stage,
      "alchemy-id": container.logicalId.toLowerCase(),
    });
  });

  test("is planned only after reading the container as absent, before apply", async () => {
    const { provider } = setup();
    expect((await planRead(provider.fetch)).ok).toBe(true);
    expect(provider.planned()).toBe(true);
    expect(provider.confirmed()).toBeUndefined();
    expect((await reconcile(provider.fetch)).ok).toBe(true);
    expect(provider.planned()).toBe(false);
  });

  test("asks for the decision immediately before the create", async () => {
    const order: string[] = [];
    const google = syntheticGoogle();
    const provider = previewDeploymentContainerProvider(
      inputOf(
        (url, init) => {
          order.push(String(init.method));
          return google.request(url, init);
        },
        async (id) => {
          order.push(`authorize ${id}`);
          return true;
        }
      )
    );
    if (!provider) throw new Error("expected a provider");
    await planRead(provider.fetch);
    await reconcile(provider.fetch);
    expect(order).toEqual([
      "GET",
      "GET",
      `authorize ${container.logicalId}`,
      "POST",
      "GET",
    ]);
  });

  test.each<readonly [string, Answer]>([
    ["a missing resource", json(404, { error: { code: 404 } })],
    ["permission denied", json(403, { error: { code: 403 } })],
    [
      "a different creation time",
      json(200, liveSecret({ createTime: "2026-12-17T09:00:01Z" })),
    ],
    ["a changed etag", json(200, { ...liveSecret(), etag: '"changed"' })],
    [
      "a different owner",
      json(200, liveSecret({ labels: containerOf(prNumber + 1).labels })),
    ],
  ])(
    "withholds the create response on %s at the independent read",
    async (_, answer) => {
      const { google, provider, deploy } = setup({
        answer: answerAt(3, answer),
      });
      expect(await deploy()).toBe(false);
      expect(provider.confirmed()).toBeUndefined();
      expect((await planRead(provider.fetch)).ok).toBe(false);
      expect(google.log).toEqual([read, read, create, read]);
    }
  );

  test("validates every readback after the create", async () => {
    const { google, provider, deploy } = setup();
    expect(await deploy()).toBe(true);
    expect((await planRead(provider.fetch)).ok).toBe(true);
    expect((await planRead(provider.fetch)).ok).toBe(true);
    expect(google.log).toEqual([read, read, create, read, read, read]);
    expect(provider.confirmed()?.createTime).toBe(createTime);
  });

  test.each<readonly [string, SecretAnswer]>([
    ["another creation time", { createTime: "2026-12-17T09:00:01Z" }],
    ["an extra label", { labels: { ...container.labels, x: "y" } }],
    ["a version alias", { versionAliases: { live: "1" } }],
  ])("closes on a readback with %s", async (_, overrides) => {
    const { google, provider, deploy } = setup({
      answer: answerAt(4, json(200, liveSecret(overrides))),
    });
    expect(await deploy()).toBe(true);
    expect((await planRead(provider.fetch)).ok).toBe(false);
    expect(provider.confirmed()).toBeUndefined();
    const sent = google.log.length;
    expect((await planRead(provider.fetch)).ok).toBe(false);
    expect(google.log).toHaveLength(sent);
  });

  const wrongResources: ReadonlyArray<readonly [string, SecretAnswer]> = [
    ["the sibling PR's labels", { labels: containerOf(prNumber + 1).labels }],
    [
      "another deployment's labels",
      { labels: containerOf(prNumber, "dpl_SyntheticOther").labels },
    ],
    [
      "the environment stack's labels",
      {
        labels: {
          ...container.labels,
          "alchemy-stack": "deskohubworkspacepreviewenvironment",
        },
      },
    ],
    ["automatic replication", { replication: { automatic: {} } }],
    [
      "another region",
      {
        replication: {
          userManaged: { replicas: [{ location: "europe-west4" }] },
        },
      },
    ],
    ["another name", { name: `projects/other/secrets/${container.secretId}` }],
    ["an expiry", { expireTime: "2027-01-01T00:00:00Z" }],
    ["a rotation", { rotation: { rotationPeriod: "3600s" } }],
    ["no creation time", { createTime: undefined }],
  ];

  test.each(wrongResources)(
    "refuses a created reply with %s, without adoption or retry",
    async (_, overrides) => {
      const { google, provider, deploy } = setup({
        answer: answerAt(2, json(200, liveSecret(overrides))),
      });
      expect(await deploy()).toBe(false);
      expect(google.log).toEqual([read, read, create]);
      expect(provider.confirmed()).toBeUndefined();
    }
  );

  test.each(wrongResources)(
    "refuses a created reply with %s itself, before the provider sees it",
    async (_, overrides) => {
      const { google, provider, send } = setup({
        answer: answerAt(2, json(200, liveSecret(overrides))),
      });
      expect((await send(read.url)).status).toBe(404);
      expect((await send(read.url)).status).toBe(404);
      await expect(
        send(create.url, { method: "POST", body: create.body })
      ).rejects.toThrow();
      expect(google.log).toEqual([read, read, create]);
      expect(provider.confirmed()).toBeUndefined();
    }
  );

  test("refuses a conflict without retry or adoption", async () => {
    const { google, asked, provider, deploy } = setup({
      answer: answerAt(2, json(409, { error: { code: 409 } })),
    });
    expect(await deploy()).toBe(false);
    expect(google.log).toEqual([read, read, create]);
    expect(asked).toEqual([container.logicalId]);
    expect(provider.confirmed()).toBeUndefined();
    expect(provider.planned()).toBe(false);
  });

  test("refuses a container that already exists, before any decision", async () => {
    const { google, asked, provider, deploy } = setup({ existing: true });
    expect(await deploy()).toBe(false);
    expect(google.log).toEqual([read]);
    expect(asked).toEqual([]);
    expect(provider.planned()).toBe(false);
  });

  test("refuses a lost reply to the create and sends nothing after it", async () => {
    const { google, provider, deploy } = setup({
      fail: (sent) => sent.method === "POST",
    });
    expect(await deploy()).toBe(false);
    expect(google.log).toEqual([read, read, create]);
    expect(provider.confirmed()).toBeUndefined();
    expect((await planRead(provider.fetch)).ok).toBe(false);
    expect(google.log).toHaveLength(3);
  });

  test.each<readonly [string, Answer]>([
    ["a server error", json(500, { error: { code: 500 } })],
    ["a forbidden read", json(403, { error: { code: 403 } })],
    ["a malformed absence", { status: 404, text: "{}" }],
  ])("refuses %s at the plan read", async (_, answer) => {
    const { google, asked, provider, deploy } = setup({
      answer: answerAt(0, answer),
    });
    expect(await deploy()).toBe(false);
    expect(google.log).toEqual([read]);
    expect(asked).toEqual([]);
    expect(provider.planned()).toBe(false);
  });

  test.each<readonly [string, (id: string) => Promise<boolean>]>([
    ["a denied decision", async () => false],
    ["a non-boolean decision", async () => JSON.parse('"yes"')],
    [
      "a failed decision",
      async () => {
        throw new Error("expired");
      },
    ],
  ])("refuses the create on %s", async (_, allowed) => {
    const { google, asked, provider, deploy } = setup({ allowed });
    expect(await deploy()).toBe(false);
    expect(google.log).toEqual([read, read]);
    expect(asked).toEqual([container.logicalId]);
    expect(provider.confirmed()).toBeUndefined();
  });

  test("refuses a decision that arrives after the provider closed", async () => {
    let release: (allowed: boolean) => void = () => undefined;
    const { google, provider, send } = setup({
      allowed: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await planRead(provider.fetch);
    await send(container.readUrl, { method: "GET" });
    const creating = send(container.createUrl, {
      method: "POST",
      body: create.body,
      headers: { "content-type": "application/json" },
    });
    await Bun.sleep(5);
    // Anything outside the contract closes the provider meanwhile.
    await send(`${container.readUrl}/versions/1`).catch(() => undefined);
    release(true);
    await expect(creating).rejects.toThrow();
    expect(google.log).toEqual([read, read]);
    expect(provider.confirmed()).toBeUndefined();
  });

  test("refuses a create before the reconcile read", async () => {
    const { google, asked, provider, send } = setup();
    await planRead(provider.fetch);
    await expect(
      send(container.createUrl, { method: "POST", body: create.body })
    ).rejects.toThrow();
    expect(google.log).toEqual([read]);
    expect(asked).toEqual([]);
  });

  test("refuses a second create", async () => {
    const { google, asked, provider, deploy, send } = setup();
    expect(await deploy()).toBe(true);
    await expect(
      send(container.createUrl, { method: "POST", body: create.body })
    ).rejects.toThrow();
    expect(google.log).toEqual([read, read, create, read]);
    expect(asked).toHaveLength(1);
    expect(provider.confirmed()).toBeUndefined();
  });

  const others: ReadonlyArray<readonly [string, string, RequestInit]> = [
    ["a version", `${container.readUrl}:addVersion`, { method: "POST" }],
    ["a version list", `${container.readUrl}/versions`, {}],
    ["a policy read", `${container.readUrl}:getIamPolicy`, { method: "POST" }],
    ["a policy write", `${container.readUrl}:setIamPolicy`, { method: "POST" }],
    ["a metadata patch", container.readUrl, { method: "PATCH", body: "{}" }],
    ["a delete", container.readUrl, { method: "DELETE" }],
    ["the sibling PR's container", containerOf(prNumber + 1).readUrl, {}],
    [
      "another deployment's container",
      containerOf(prNumber, "dpl_SyntheticOther").readUrl,
      {},
    ],
    [
      "the database secret",
      container.readUrl.replace(/-runtime-[0-9a-f]+$/, "-database"),
      {},
    ],
    [
      "a list",
      `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProject}/secrets`,
      {},
    ],
    [
      "a regional endpoint",
      container.readUrl.replace(
        "secretmanager.",
        "secretmanager.europe-west1.rep."
      ),
      {},
    ],
    ["a query on the read", `${container.readUrl}?view=FULL`, {}],
    [
      "an automatic create",
      container.createUrl,
      {
        method: "POST",
        body: JSON.stringify({
          replication: { automatic: {} },
          labels: container.labels,
        }),
      },
    ],
    [
      "a create with a payload",
      container.createUrl,
      {
        method: "POST",
        body: JSON.stringify({
          ...JSON.parse(create.body),
          annotations: { payload: "x" },
        }),
      },
    ],
    ["a read with a body", container.readUrl, { method: "POST", body: "" }],
  ];

  test.each(others)("refuses %s before sending", async (_, url, init) => {
    const { google, asked, provider, send } = setup();
    await planRead(provider.fetch);
    await send(container.readUrl);
    await expect(send(url, init)).rejects.toThrow();
    expect(google.log).toEqual([read, read]);
    expect(asked).toEqual([]);
    expect(provider.planned()).toBe(false);
  });

  test("refuses a request without its access token", async () => {
    const { google, provider } = setup();
    await expect(provider.fetch(container.readUrl)).rejects.toThrow();
    await expect(
      provider.fetch(container.readUrl, {
        headers: { authorization: "Bearer other-synthetic-token" },
      })
    ).rejects.toThrow();
    expect(google.log).toEqual([]);
  });

  test("refuses overlapping requests and closes", async () => {
    const { google, provider, send } = setup();
    const results = await Promise.allSettled([
      send(container.readUrl),
      send(container.readUrl),
    ]);
    expect(results.some((result) => result.status === "rejected")).toBe(true);
    await expect(send(container.readUrl)).rejects.toThrow();
    expect(google.log.length).toBeLessThanOrEqual(1);
    expect(provider.planned()).toBe(false);
  });

  test("answers NOT_FOUND with nothing from Google's own answer", async () => {
    const { send } = setup({
      answer: answerAt(0, {
        status: 404,
        text: JSON.stringify({
          error: {
            code: 404,
            status: "NOT_FOUND",
            message: "secret detail from Google",
          },
        }),
      }),
    });
    const answer = await send(container.readUrl);
    expect(answer.status).toBe(404);
    expect(await answer.text()).not.toContain("secret detail");
    expect(notFoundText).toContain("NOT_FOUND");
  });

  test("keeps the sibling PR and another deployment apart", async () => {
    for (const [pr, deployment] of [
      [prNumber + 1, deploymentId],
      [prNumber, "dpl_SyntheticOther"],
    ] as const) {
      const google = syntheticGoogle();
      const provider = previewDeploymentContainerProvider({
        ...inputOf(google.request, async () => true),
        prNumber: pr,
        deploymentId: deployment,
      });
      if (!provider) throw new Error("expected a provider");
      expect((await planRead(provider.fetch)).ok).toBe(false);
      expect(google.log).toEqual([]);
    }
  });

  test("copies its input", async () => {
    const google = syntheticGoogle();
    const input = { ...inputOf(google.request, async () => true) };
    const provider = previewDeploymentContainerProvider(input);
    if (!provider) throw new Error("expected a provider");
    Object.assign(input, {
      prNumber: prNumber + 1,
      deploymentId: "dpl_SyntheticOther",
      authorize: async () => false,
      request: async () => Response.json({}),
    });
    expect((await planRead(provider.fetch)).ok).toBe(true);
    expect((await reconcile(provider.fetch)).ok).toBe(true);
    expect(google.log).toEqual([read, read, create, read]);
    expect(provider.confirmed()?.secretId).toBe(container.secretId);
  });
});

describe("previewDeploymentContainerProvider inputs", () => {
  const valid = (
    request: PreviewDeploymentContainerRequest["request"],
    authorize: PreviewDeploymentContainerRequest["authorize"]
  ) => inputOf(request, authorize);
  const cases: Array<
    [string, (base: PreviewDeploymentContainerRequest) => object]
  > = [
    ["an extra key", (b) => ({ ...b, url: "https://secretmanager" })],
    ["a step", (b) => ({ ...b, step: "services" })],
    ["a payload", (b) => ({ ...b, payload: "x" })],
    ["a region", (b) => ({ ...b, region: "europe-west4" })],
    ["a missing deployment", ({ deploymentId: _, ...b }) => b],
    ["a missing permission", ({ authorize: _, ...b }) => b],
    [
      "a symbol key",
      (b) => Object.assign({ ...b }, { [Symbol("member")]: "x" }),
    ],
    [
      "an accessor key",
      (b) => {
        const copy = { ...b };
        Object.defineProperty(copy, "deploymentId", {
          enumerable: true,
          get: () => {
            void b.authorize("read an accessor");
            return deploymentId;
          },
        });
        return copy;
      },
    ],
    ["a non-plain object", (b) => Object.assign(Object.create({ x: 1 }), b)],
    ["an array", () => []],
    ["a plain access token", (b) => ({ ...b, accessToken: token })],
    [
      "a malformed access token",
      (b) => ({ ...b, accessToken: Redacted.make("bad token") }),
    ],
    ["a non-function request", (b) => ({ ...b, request: {} })],
    ["a non-function permission", (b) => ({ ...b, authorize: "yes" })],
    ["a zero PR", (b) => ({ ...b, prNumber: 0 })],
    ["a fractional PR", (b) => ({ ...b, prNumber: 1.5 })],
    ["a string PR", (b) => ({ ...b, prNumber: "1878" })],
    ["an invalid deployment", (b) => ({ ...b, deploymentId: "dpl_" })],
    ["a deployment with a path", (b) => ({ ...b, deploymentId: "dpl_a/b" })],
    ["a non-string deployment", (b) => ({ ...b, deploymentId: 1 })],
  ];

  test.each(cases)(
    "refuses to start with %s, before any request",
    (_, make) => {
      const calls: string[] = [];
      const input = make(
        valid(
          async (url) => {
            calls.push(url);
            return Response.json({});
          },
          async (id) => {
            calls.push(id);
            return true;
          }
        )
      );
      expect(
        Reflect.apply(previewDeploymentContainerProvider, undefined, [input])
      ).toBeUndefined();
      expect(calls).toEqual([]);
    }
  );

  test("refuses no object at all", () => {
    expect(
      Reflect.apply(previewDeploymentContainerProvider, undefined, [null])
    ).toBeUndefined();
  });

  test("accepts a null-prototype object with exactly its keys", () => {
    const input = Object.assign(
      Object.create(null),
      valid(
        async () => Response.json({}),
        async () => true
      )
    );
    expect(previewDeploymentContainerProvider(input)).toBeDefined();
  });
});
