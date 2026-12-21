import { describe, expect, test } from "bun:test";
import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as IAM from "@alchemy.run/gcp/IAM";
import * as SecretManager from "@alchemy.run/gcp/SecretManager";
import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewFoundationSecrets,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import { evaluate } from "../stack-evaluation.test-utils";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import { previewFoundationIdentities } from "./preview-foundation-identities";

const prNumber = 1878;
const token = "synthetic-access-token";
const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const scope = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
const resources = scope(prNumber);
const stage = resources.environment_id;
const otherStage = scope(prNumber + 1).environment_id;
const createTime = "2026-12-16T09:00:00.123456Z";
const uniqueId = "104875349028357810231";
const secretCases = Record.collect(
  previewFoundationSecrets,
  (purpose, { secret }) => ({
    purpose,
    logicalId: secret,
    secretId: `${stage}-${purpose}`,
    otherSecretId: `${otherStage}-${purpose}`,
    siblingPurpose: purpose === "database" ? "settings" : "database",
    siblingLogicalId:
      purpose === "database"
        ? previewFoundationSecrets.settings.secret
        : previewFoundationSecrets.database.secret,
  })
);
type SecretCase = (typeof secretCases)[number];
const databaseSecret = secretCases[0];
if (databaseSecret?.purpose !== "database")
  throw new Error("expected the database secret first");

const descriptorsOf = (pr: number) => {
  const all = previewFoundationIdentities(pr);
  const byId = (logicalId: string) => {
    const found = all.find((descriptor) => descriptor.logicalId === logicalId);
    if (found === undefined) throw new Error(`no descriptor ${logicalId}`);
    return found;
  };
  return { all, byId };
};
const descriptors = descriptorsOf(prNumber);

/** One account per role, with its own and the next PR's email. */
const accountCases = Record.collect(
  previewAccountLogicalIds,
  (role, logicalId) => ({
    role,
    logicalId,
    email: resources.service_accounts[role],
    otherEmail: scope(prNumber + 1).service_accounts[role],
  })
);
type AccountCase = (typeof accountCases)[number];
const apiAccount = accountCases[0];
if (apiAccount?.role !== "api")
  throw new Error("expected the api account first");

const ownership = (logicalId: string, prStage = stage) => ({
  "alchemy-stack": previewEnvironmentState.stack.toLowerCase(),
  "alchemy-stage": prStage,
  "alchemy-id": logicalId.toLowerCase(),
});
const marker = (logicalId: string, prStage = stage) =>
  `[alchemy alchemy-stack=${previewEnvironmentState.stack.toLowerCase()} alchemy-stage=${prStage} alchemy-id=${logicalId.toLowerCase()}]`;

/** Fields a live account may differ in. */
interface AccountAnswer {
  readonly name?: string;
  readonly projectId?: string;
  readonly uniqueId?: string;
  readonly email?: string;
  readonly description?: string;
  readonly etag?: string;
  readonly oauth2ClientId?: string;
  readonly displayName?: string;
  readonly disabled?: boolean;
  readonly keys?: ReadonlyArray<string>;
}

/** Google's account as it answers a create or a read. */
const liveAccount = (
  account: AccountCase,
  overrides: AccountAnswer = {}
): AccountAnswer => ({
  name: `projects/${project}/serviceAccounts/${account.email}`,
  projectId: project,
  uniqueId,
  email: account.email,
  description: marker(account.logicalId),
  etag: "MDEwMjE5MjA=",
  oauth2ClientId: uniqueId,
  ...overrides,
});

interface Replica {
  readonly location: string;
  readonly customerManagedEncryption?: { readonly kmsKeyName: string };
}

/** Fields a live secret may differ in. */
interface SecretAnswer {
  readonly name?: string;
  readonly replication?: {
    readonly automatic?: Readonly<Record<string, string>>;
    readonly userManaged?: { readonly replicas: ReadonlyArray<Replica> };
  };
  readonly createTime?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly etag?: string;
  readonly annotations?: Readonly<Record<string, string>>;
  readonly versionAliases?: Readonly<Record<string, string>>;
  readonly topics?: ReadonlyArray<{ readonly name: string }>;
  readonly rotation?: { readonly rotationPeriod: string };
  readonly expireTime?: string;
  readonly versionDestroyTtl?: string;
  readonly tags?: Readonly<Record<string, string>>;
}

/** The account without the fields Google may leave out. */
const bareAccount = () => {
  const { etag: _e, oauth2ClientId: _o, ...bare } = liveAccount(apiAccount);
  return bare;
};

const liveSecret = (
  secret: SecretCase,
  overrides: SecretAnswer = {}
): SecretAnswer => ({
  name: `projects/${previewSandboxProjectNumber}/secrets/${secret.secretId}`,
  replication: { userManaged: { replicas: [{ location: region }] } },
  createTime,
  labels: ownership(secret.logicalId),
  etag: '"16455b7c5d1a8f"',
  ...overrides,
});

const notFound = {
  status: 404,
  body: { error: { code: 404, message: "absent", status: "NOT_FOUND" } },
};

interface Answer {
  readonly status: number;
  readonly body: AccountAnswer | SecretAnswer | typeof notFound.body;
}

interface Sent {
  readonly method: string;
  readonly url: string;
  /** The raw request body, empty for none. */
  readonly body: string;
}

/** Synthetic Google: answers each `METHOD url` from its queue, last repeating. */
const fakeGoogle = (
  script: Readonly<Record<string, ReadonlyArray<Answer>>>
) => {
  const log: Sent[] = [];
  const queues = new Map(
    Object.entries(script).map(([key, answers]) => [key, [...answers]])
  );
  const fetch: typeof globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const raw = await request.text();
      log.push({
        method: request.method,
        url: request.url,
        body: raw,
      });
      const queue = queues.get(`${request.method} ${request.url}`) ?? [];
      const answer = queue.length > 1 ? queue.shift() : queue[0];
      // Unscripted: a final, non-retryable refusal.
      const status = answer?.status ?? 400;
      const body = answer?.body ?? {
        error: { code: 400, status: "INVALID_ARGUMENT" },
      };
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  return { log, fetch };
};

const sent = (fake: ReturnType<typeof fakeGoogle>) =>
  fake.log.map((entry) => `${entry.method} ${entry.url}`);
const methods = (fake: ReturnType<typeof fakeGoogle>) =>
  fake.log.map((entry) => entry.method);
const postedBody = (fake: ReturnType<typeof fakeGoogle>) => {
  const body = fake.log.find((entry) => entry.method === "POST")?.body;
  return body ? JSON.parse(body) : undefined;
};

/** The resources the real draining declaration registers, by logical ID. */
const declared = async () => {
  const { exit, resources: registered } = await evaluate(
    declarePreviewEnvironmentDatabase({ prNumber, mode: "draining" }).pipe(
      Effect.provideService(Stage, stage)
    ),
    { name: previewEnvironmentState.stack, stage }
  );
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
  return registered;
};

const ambient = Layer.mergeAll(
  Layer.succeed(
    GcpEnvironment,
    Effect.succeed({ accessToken: Redacted.make(token), project, region })
  ),
  Layer.succeed(
    Credentials,
    Effect.succeed({ accessToken: Redacted.make(token), projectId: project })
  ),
  FetchHttpClient.layer
);

const inPreviewStack = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  fetch: typeof globalThis.fetch
) =>
  program.pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(Stage, stage),
    Effect.provideService(Stack.Stack, {
      name: previewEnvironmentState.stack,
      stage,
      resources: {},
      bindings: {},
      actions: {},
    })
  );

/** Plans a read and applies a create of one account, as a first deploy does. */
const deployAccount = async (
  logicalId: string,
  script: Readonly<Record<string, ReadonlyArray<Answer>>>
) => {
  const fake = fakeGoogle(script);
  const props = (await declared())[logicalId]?.Props;
  const program = Effect.gen(function* () {
    const found = yield* tryFindProviderByType<IAM.ServiceAccount>(
      IAM.ServiceAccount.Type
    );
    if (Option.isNone(found)) throw new Error("expected the provider");
    const provider = found.value;
    if (provider.read === undefined) throw new Error("expected a read");
    const base = { id: logicalId, fqn: logicalId, instanceId: "inst-1" };
    const read = yield* provider.read({
      ...base,
      olds: props,
      output: undefined,
    });
    const output = yield* provider.reconcile({
      ...base,
      news: props,
      olds: undefined,
      output: undefined,
      session: { note: () => Effect.void },
      bindings: [],
    });
    return { read, output };
  }).pipe(
    Effect.provide(
      IAM.ServiceAccountProvider().pipe(Layer.provideMerge(ambient))
    )
  );
  const exit = await Effect.runPromiseExit(inPreviewStack(program, fake.fetch));
  return { fake, exit };
};

/** Plans a read and applies a create of one secret, as a first deploy does. */
const deploySecret = async (
  logicalId: string,
  script: Readonly<Record<string, ReadonlyArray<Answer>>>
) => {
  const fake = fakeGoogle(script);
  const props = (await declared())[logicalId]?.Props;
  const program = Effect.gen(function* () {
    const found = yield* tryFindProviderByType<SecretManager.Secret>(
      SecretManager.Secret.Type
    );
    if (Option.isNone(found)) throw new Error("expected the provider");
    const provider = found.value;
    if (provider.read === undefined) throw new Error("expected a read");
    const base = {
      id: logicalId,
      fqn: logicalId,
      instanceId: "inst-1",
    };
    const read = yield* provider.read({
      ...base,
      olds: props,
      output: undefined,
    });
    const output = yield* provider.reconcile({
      ...base,
      news: props,
      olds: undefined,
      output: undefined,
      session: { note: () => Effect.void },
      bindings: [],
    });
    return { read, output };
  }).pipe(
    Effect.provide(
      SecretManager.SecretProvider().pipe(Layer.provideMerge(ambient))
    )
  );
  const exit = await Effect.runPromiseExit(inPreviewStack(program, fake.fetch));
  return { fake, exit };
};

/** A first create: absent at plan and reconcile, then the scripted answers. */
const createAccount = (account: AccountCase, created: AccountAnswer) => {
  const descriptor = descriptors.byId(account.logicalId);
  return deployAccount(account.logicalId, {
    [`GET ${descriptor.readUrl}`]: [
      notFound,
      notFound,
      { status: 200, body: created },
    ],
    [`POST ${descriptor.createUrl}`]: [{ status: 200, body: created }],
  });
};

const createSecret = (secret: SecretCase, created: SecretAnswer) => {
  const descriptor = descriptors.byId(secret.logicalId);
  return deploySecret(secret.logicalId, {
    [`GET ${descriptor.readUrl}`]: [notFound],
    [`POST ${descriptor.createUrl}`]: [{ status: 200, body: created }],
  });
};

describe("previewFoundationIdentities descriptors", () => {
  test("lists the five accounts in role order, then the database and settings secrets", () => {
    expect(descriptors.all.map((descriptor) => descriptor.logicalId)).toEqual([
      ...Object.values(previewAccountLogicalIds),
      ...secretCases.map((secret) => secret.logicalId),
    ]);
    expect(
      descriptors.all.map((descriptor) => descriptor.readAfterCreate)
    ).toEqual([true, true, true, true, true, false, false]);
  });

  test("covers every account and secret the draining declaration registers, and nothing it does not", async () => {
    const registered = await declared();
    const created = Object.entries(registered)
      .filter(([, entry]) =>
        ["GCP.IAM.ServiceAccount", "GCP.SecretManager.Secret"].includes(
          entry.Type
        )
      )
      .map(([id]) => id)
      .sort();
    expect(created).toEqual(
      descriptors.all.map((descriptor) => descriptor.logicalId).sort()
    );
    for (const entry of Object.values(registered)) {
      expect(entry.Type).not.toMatch(/SecretVersion|ServiceAccountKey/);
    }
  });

  test.each(accountCases)(
    "names the $role account's canonical URLs and marker-only body",
    (account) => {
      const descriptor = descriptors.byId(account.logicalId);
      expect(descriptor.readUrl).toBe(
        `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts/${account.email}`
      );
      expect(descriptor.createUrl).toBe(
        `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`
      );
      expect(JSON.stringify(descriptor.body)).toBe(
        JSON.stringify({
          accountId: account.email.split("@")[0],
          serviceAccount: { description: marker(account.logicalId) },
        })
      );
    }
  );

  test.each(secretCases)(
    "names the $purpose secret's canonical URLs and labels-and-replication body",
    (secret) => {
      const descriptor = descriptors.byId(secret.logicalId);
      expect(descriptor.readUrl).toBe(
        `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secret.secretId}`
      );
      expect(descriptor.createUrl).toBe(
        `https://secretmanager.googleapis.com/v1/projects/${project}/secrets?secretId=${secret.secretId}`
      );
      expect(JSON.stringify(descriptor.body)).toBe(
        JSON.stringify({
          replication: { userManaged: { replicas: [{ location: region }] } },
          labels: ownership(secret.logicalId),
        })
      );
    }
  );

  test("gives the same head of two PRs disjoint contracts and identities", () => {
    const other = descriptorsOf(prNumber + 1);
    const own = new Set(
      descriptors.all.flatMap((descriptor) => [
        descriptor.readUrl,
        JSON.stringify(descriptor.body),
      ])
    );
    for (const descriptor of other.all) {
      expect(own.has(descriptor.readUrl)).toBe(false);
      expect(own.has(JSON.stringify(descriptor.body))).toBe(false);
    }
    // Accounts share the project's create URL; each secret's names its ID.
    for (const secret of secretCases) {
      const descriptor = descriptors.byId(secret.logicalId);
      expect(other.byId(secret.logicalId).createUrl).not.toBe(
        descriptor.createUrl
      );
    }
    for (const account of accountCases) {
      const answer = JSON.stringify(
        liveAccount(account, {
          name: `projects/${project}/serviceAccounts/${account.otherEmail}`,
          email: account.otherEmail,
          description: marker(account.logicalId, otherStage),
        })
      );
      expect(other.byId(account.logicalId).identity(answer)).toBe(uniqueId);
      expect(
        descriptors.byId(account.logicalId).identity(answer)
      ).toBeUndefined();
    }
    for (const secret of secretCases) {
      const otherSecret = JSON.stringify(
        liveSecret(secret, {
          name: `projects/${project}/secrets/${secret.otherSecretId}`,
          labels: ownership(secret.logicalId, otherStage),
        })
      );
      expect(other.byId(secret.logicalId).identity(otherSecret)).toBe(
        createTime
      );
      expect(
        descriptors.byId(secret.logicalId).identity(otherSecret)
      ).toBeUndefined();
    }
  });

  test.each([0, -1, 1.5, Number.NaN, 1_000_000_000])(
    "throws for PR %p",
    (value) => {
      expect(() => previewFoundationIdentities(value)).toThrow();
    }
  );
});

describe("previewFoundationIdentities account identity", () => {
  const descriptor = descriptors.byId(apiAccount.logicalId);
  const own = (overrides: AccountAnswer = {}) =>
    JSON.stringify(liveAccount(apiAccount, overrides));
  const { description: _d, ...noDescription } = liveAccount(apiAccount);
  const { uniqueId: _u, ...noUniqueId } = liveAccount(apiAccount);

  test("accepts the created account with or without its optional fields", () => {
    expect(descriptor.identity(own())).toBe(uniqueId);
    expect(descriptor.identity(JSON.stringify(bareAccount()))).toBe(uniqueId);
    expect(descriptor.identity(own({ displayName: "", disabled: false }))).toBe(
      uniqueId
    );
  });

  test.each([
    [
      "another role's account",
      JSON.stringify(liveAccount(accountCases[1] ?? apiAccount)),
    ],
    [
      "another stage's marker",
      own({ description: marker(apiAccount.logicalId, otherStage) }),
    ],
    [
      "another logical ID's marker",
      own({ description: marker(databaseSecret.logicalId) }),
    ],
    [
      "a user description after the marker",
      own({ description: `${marker(apiAccount.logicalId)}\nx` }),
    ],
    ["no marker", own({ description: "" })],
    ["a missing description", JSON.stringify(noDescription)],
    ["a display name", own({ displayName: "api" })],
    ["a disabled account", own({ disabled: true })],
    ["another project", own({ projectId: "deskohub-workspace-production" })],
    [
      "a project-number name",
      own({
        name: `projects/${previewSandboxProjectNumber}/serviceAccounts/${apiAccount.email}`,
      }),
    ],
    [
      "a wildcard-project name",
      own({ name: `projects/-/serviceAccounts/${apiAccount.email}` }),
    ],
    ["another email", own({ email: apiAccount.otherEmail })],
    ["a missing unique ID", JSON.stringify(noUniqueId)],
    ["a non-numeric unique ID", own({ uniqueId: "abc" })],
    ["an unknown field", own({ keys: [] })],
    ["a Google error", JSON.stringify(notFound.body)],
    ["an array", JSON.stringify([liveAccount(apiAccount)])],
    ["invalid JSON", "{"],
    ["an empty body", ""],
  ])("refuses %s", (_, answer) => {
    expect(descriptor.identity(answer)).toBeUndefined();
  });
});

describe.each(secretCases)(
  "previewFoundationIdentities $purpose secret identity",
  (secret) => {
    const secretDescriptor = descriptors.byId(secret.logicalId);
    const own = (overrides: SecretAnswer = {}) =>
      JSON.stringify(liveSecret(secret, overrides));
    const { createTime: _c, ...noCreateTime } = liveSecret(secret);
    const { etag: _e, ...noEtag } = liveSecret(secret);

    test("accepts the created secret under the project ID or number", () => {
      expect(secretDescriptor.identity(own())).toBe(createTime);
      expect(
        secretDescriptor.identity(
          own({ name: `projects/${project}/secrets/${secret.secretId}` })
        )
      ).toBe(createTime);
      expect(
        secretDescriptor.identity(
          JSON.stringify({
            ...noEtag,
            annotations: {},
            versionAliases: {},
            topics: [],
          })
        )
      ).toBe(createTime);
    });

    test.each<readonly [string, SecretAnswer]>([
      [
        "another PR's secret",
        { name: `projects/${project}/secrets/${secret.otherSecretId}` },
      ],
      [
        "the sibling foundation secret's name",
        {
          name: `projects/${project}/secrets/${stage}-${secret.siblingPurpose}`,
        },
      ],
      [
        "the sibling foundation secret's full answer",
        {
          name: `projects/${previewSandboxProjectNumber}/secrets/${stage}-${secret.siblingPurpose}`,
          labels: ownership(secret.siblingLogicalId),
        },
      ],
      [
        "another purpose",
        { name: `projects/${project}/secrets/${stage}-other` },
      ],
      [
        "another project",
        {
          name: `projects/deskohub-workspace-production/secrets/${secret.secretId}`,
        },
      ],
      ["a short name", { name: secret.secretId }],
      ["automatic replication", { replication: { automatic: {} } }],
      [
        "another region",
        {
          replication: {
            userManaged: { replicas: [{ location: "europe-west3" }] },
          },
        },
      ],
      [
        "a second replica",
        {
          replication: {
            userManaged: {
              replicas: [{ location: region }, { location: "europe-west3" }],
            },
          },
        },
      ],
      [
        "customer-managed encryption",
        {
          replication: {
            userManaged: {
              replicas: [
                {
                  location: region,
                  customerManagedEncryption: { kmsKeyName: "k" },
                },
              ],
            },
          },
        },
      ],
      [
        "a missing ownership label",
        {
          labels: {
            "alchemy-stack": previewEnvironmentState.stack.toLowerCase(),
            "alchemy-stage": stage,
          },
        },
      ],
      [
        "another stage's labels",
        { labels: ownership(secret.logicalId, otherStage) },
      ],
      [
        "another logical ID's labels",
        { labels: ownership(apiAccount.logicalId) },
      ],
      [
        "the sibling secret's labels",
        { labels: ownership(secret.siblingLogicalId) },
      ],
      [
        "an extra label",
        { labels: { ...ownership(secret.logicalId), team: "x" } },
      ],
      ["annotations", { annotations: { a: "b" } }],
      ["version aliases", { versionAliases: { current: "1" } }],
      ["topics", { topics: [{ name: "projects/p/topics/t" }] }],
      ["rotation", { rotation: { rotationPeriod: "86400s" } }],
      ["an expiry", { expireTime: createTime }],
      ["a version destroy TTL", { versionDestroyTtl: "86400s" }],
      ["tags", { tags: { "123/env": "prod" } }],
      ["an invalid creation time", { createTime: "yesterday" }],
    ])("refuses %s", (_, overrides) => {
      expect(secretDescriptor.identity(own(overrides))).toBeUndefined();
    });

    test.each([
      ["a missing creation time", JSON.stringify(noCreateTime)],
      ["a Google error", JSON.stringify(notFound.body)],
      ["invalid JSON", "{"],
      ["an account", JSON.stringify(liveAccount(apiAccount))],
    ])("refuses %s", (_, answer) => {
      expect(secretDescriptor.identity(answer)).toBeUndefined();
    });
  }
);

describe("previewFoundationIdentities under the installed providers", () => {
  test.each(accountCases)(
    "the $role account provider reads, posts the exact body and reads back, nothing more",
    async (account) => {
      const descriptor = descriptors.byId(account.logicalId);
      const created = liveAccount(account);
      const { fake, exit } = await createAccount(account, created);

      if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.read).toBeUndefined();
      expect(sent(fake)).toEqual([
        `GET ${descriptor.readUrl}`,
        `GET ${descriptor.readUrl}`,
        `POST ${descriptor.createUrl}`,
        `GET ${descriptor.readUrl}`,
      ]);
      expect(fake.log[2]?.body).toBe(JSON.stringify(descriptor.body));
      expect(descriptor.identity(JSON.stringify(created))).toBe(uniqueId);
      expect(exit.value.output).toMatchObject({
        email: account.email,
        uniqueId,
      });
    }
  );

  test.each(secretCases)(
    "the $purpose secret provider reads and posts the exact body, with no readback",
    async (secret) => {
      const descriptor = descriptors.byId(secret.logicalId);
      const { fake, exit } = await createSecret(secret, liveSecret(secret));

      if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.read).toBeUndefined();
      expect(sent(fake)).toEqual([
        `GET ${descriptor.readUrl}`,
        `GET ${descriptor.readUrl}`,
        `POST ${descriptor.createUrl}`,
      ]);
      expect(fake.log[2]?.body).toBe(JSON.stringify(descriptor.body));
      expect(exit.value.output).toMatchObject({
        createTime,
        secretId: secret.secretId,
      });
    }
  );

  test.each(secretCases)(
    "every accepted $purpose secret variant leaves the provider without a PATCH",
    async (secret) => {
      const descriptor = descriptors.byId(secret.logicalId);
      for (const variant of [
        liveSecret(secret, {
          name: `projects/${project}/secrets/${secret.secretId}`,
        }),
        {
          ...liveSecret(secret),
          annotations: {},
          versionAliases: {},
          topics: [],
        },
      ]) {
        expect(descriptor.identity(JSON.stringify(variant))).toBe(createTime);
        const { fake, exit } = await createSecret(secret, variant);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(methods(fake)).toEqual(["GET", "GET", "POST"]);
      }
    }
  );

  test("an accepted account variant leaves the provider without a PATCH", async () => {
    const variant = { ...bareAccount(), displayName: "", disabled: false };
    const descriptor = descriptors.byId(apiAccount.logicalId);
    expect(descriptor.identity(JSON.stringify(variant))).toBe(uniqueId);

    const { fake, exit } = await createAccount(apiAccount, variant);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(methods(fake)).toEqual(["GET", "GET", "POST", "GET"]);
  });

  test("an answer the identity refuses is one the account provider would patch", async () => {
    const drifted = liveAccount(apiAccount, { displayName: "api" });
    const descriptor = descriptors.byId(apiAccount.logicalId);
    expect(descriptor.identity(JSON.stringify(drifted))).toBeUndefined();

    const { fake } = await createAccount(apiAccount, drifted);

    expect(methods(fake)).toContain("PATCH");
    expect(postedBody(fake)).toEqual(descriptor.body);
  });

  test.each(secretCases)(
    "an answer the $purpose secret identity refuses is one the secret provider would patch",
    async (secret) => {
      const descriptor = descriptors.byId(secret.logicalId);
      const drifted = liveSecret(secret, { annotations: { a: "b" } });
      expect(descriptor.identity(JSON.stringify(drifted))).toBeUndefined();

      const { fake } = await createSecret(secret, drifted);

      expect(methods(fake)).toContain("PATCH");
    }
  );

  test("the provider adopts an owned account the plan read finds, so the caller must refuse a present one", async () => {
    const descriptor = descriptors.byId(apiAccount.logicalId);
    const { fake, exit } = await deployAccount(apiAccount.logicalId, {
      [`GET ${descriptor.readUrl}`]: [
        { status: 200, body: liveAccount(apiAccount) },
      ],
    });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(methods(fake)).toEqual(["GET", "GET", "GET"]);
  });
});
