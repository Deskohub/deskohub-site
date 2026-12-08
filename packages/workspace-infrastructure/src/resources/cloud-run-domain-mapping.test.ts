import { describe, expect, test } from "bun:test";
import { Credentials } from "@alchemy.run/gcp";
import { Unowned } from "alchemy/AdoptPolicy";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import { layerNonInteractive } from "alchemy/Interaction";
import { type ProviderService, tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import {
  HttpClient,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import workspaceStack from "../../alchemy.run";
import {
  CloudRunDomainMapping,
  type CloudRunDomainMappingAttributes,
  type CloudRunDomainMappingProps,
  cloudRunDomainMappingProviders,
} from "./cloud-run-domain-mapping";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
}

interface FakeResponse {
  readonly status: number;
  readonly body?: unknown;
}

const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const domain = "webhooks.workspace.example.com";
const routeName = "workspace-webhooks";
const accessToken = "test-access-token";

const collection = `https://${region}-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/${project}/domainmappings`;
const mappingUrl = `${collection}/${domain}`;

const props: CloudRunDomainMappingProps = {
  project,
  region,
  domain,
  routeName,
};

const cname = {
  name: "webhooks.workspace",
  type: "CNAME",
  rrdata: "ghs.googlehosted.com.",
};

const liveMapping = (
  route: string,
  records: ReadonlyArray<typeof cname> = []
) => ({
  apiVersion: "domains.cloudrun.com/v1",
  kind: "DomainMapping",
  metadata: { name: domain, namespace: project },
  spec: { routeName: route, certificateMode: "AUTOMATIC" },
  status: {
    resourceRecords: records,
    conditions: [
      {
        type: "CertificateProvisioned",
        status: "Unknown",
        reason: "CertificatePending",
        message: "Waiting for DNS",
      },
    ],
  },
});

/** A mapping Cloud Run is deleting in the background. */
const terminatingMapping = (route: string) => {
  const live = liveMapping(route);
  return {
    ...live,
    metadata: { ...live.metadata, deletionTimestamp: "2026-12-08T16:00:00Z" },
  };
};

const ourAttributes: CloudRunDomainMappingAttributes = {
  ...props,
  resourceRecords: [],
};

const requestBody = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : undefined;

/** Answers requests from a queue per method and URL, recording each one. */
const fakeCloudRun = (script: Record<string, ReadonlyArray<FakeResponse>>) => {
  const calls: RecordedRequest[] = [];
  const queues = new Map(
    Object.entries(script).map(([key, answers]) => [key, [...answers]])
  );
  const client = HttpClient.make((request, url) => {
    const key = `${request.method} ${url.toString()}`;
    const body = requestBody(request);
    calls.push(
      body === undefined
        ? { method: request.method, url: url.toString() }
        : { method: request.method, url: url.toString(), body }
    );
    // The last scripted answer repeats; an unscripted request fails.
    const queue = queues.get(key) ?? [];
    const answer: FakeResponse = (queue.length > 1
      ? queue.shift()
      : queue[0]) ?? {
      status: 599,
      body: { error: { message: `unscripted ${key}` } },
    };
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          answer.body === undefined ? "" : JSON.stringify(answer.body),
          {
            status: answer.status,
            headers: { "content-type": "application/json" },
          }
        )
      )
    );
  });
  return { calls, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const fakeCredentials = Layer.succeed(
  Credentials,
  Effect.succeed({
    accessToken: Redacted.make(accessToken),
    projectId: project,
  })
);

const testStack = {
  name: "DeskohubWorkspace",
  stage: "sandbox",
  resources: {},
  bindings: {},
  actions: {},
};

const session = { note: () => Effect.void };

/**
 * Runs one provider operation against the fake, stepping the test clock
 * past every backoff and polling interval, and returns its exit and logs.
 */
const runProvider = async <A, E>(
  fake: ReturnType<typeof fakeCloudRun>,
  operation: (
    provider: ProviderService<CloudRunDomainMapping>
  ) => Effect.Effect<A, E>
) => {
  const logs: string[] = [];
  const capture = Logger.make(({ message }) => {
    logs.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* tryFindProviderByType<CloudRunDomainMapping>(
        CloudRunDomainMapping.Type
      );
      if (Option.isNone(provider)) {
        throw new Error("expected the domain mapping provider");
      }
      const fiber = yield* Effect.forkChild(
        Effect.exit(operation(provider.value))
      );
      yield* TestClock.adjust("30 minutes");
      return yield* Fiber.join(fiber);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          cloudRunDomainMappingProviders.pipe(
            Layer.provide(Layer.mergeAll(fakeCredentials, fake.layer))
          ),
          TestClock.layer(),
          Logger.layer([capture])
        )
      ),
      Effect.provideService(Stage, "sandbox"),
      Effect.provideService(Stack.Stack, testStack)
    )
  );
  return { exit, logs };
};

/** The recorded props match the recorded output unless a test says otherwise. */
const reconcileInput = (
  output: CloudRunDomainMappingAttributes | undefined,
  olds: CloudRunDomainMappingProps | undefined = output === undefined
    ? undefined
    : { ...props, routeName: output.routeName }
) => ({
  id: "WebhooksDomainMapping",
  fqn: "WebhooksDomainMapping",
  instanceId: "inst-1",
  news: props,
  olds,
  output,
  session,
  bindings: [],
});

const deleteInput = (
  output: CloudRunDomainMappingAttributes,
  olds: CloudRunDomainMappingProps = props
) => ({
  id: "WebhooksDomainMapping",
  fqn: "WebhooksDomainMapping",
  instanceId: "inst-1",
  olds,
  output,
  session,
  bindings: [],
});

const readInput = (output: CloudRunDomainMappingAttributes | undefined) => ({
  id: "WebhooksDomainMapping",
  fqn: "WebhooksDomainMapping",
  instanceId: "inst-1",
  olds: props,
  output,
});

const success = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) {
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
};

const failure = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) {
    throw new Error("expected a failure");
  }
  return Cause.pretty(exit.cause);
};

describe("CloudRunDomainMapping provider", () => {
  test("creates an absent mapping for the route with automatic certificates", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [{ status: 404 }],
      [`POST ${collection}`]: [
        { status: 200, body: liveMapping(routeName, [cname]) },
      ],
    });

    const { exit, logs } = await runProvider(fake, (provider) =>
      provider.reconcile(reconcileInput(undefined))
    );

    expect(success(exit)).toEqual({ ...props, resourceRecords: [cname] });
    expect(fake.calls).toEqual([
      { method: "GET", url: mappingUrl },
      {
        method: "POST",
        url: collection,
        body: {
          apiVersion: "domains.cloudrun.com/v1",
          kind: "DomainMapping",
          metadata: { name: domain, namespace: project },
          spec: { routeName, certificateMode: "AUTOMATIC" },
        },
      },
    ]);
    expect(logs.some((line) => line.includes(cname.rrdata))).toBe(true);
    expect(logs.some((line) => line.includes("CertificatePending"))).toBe(true);
    expect(logs.join("\n")).not.toContain(accessToken);
  });

  test("adopts a mapping that already exists for the same route", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 404 },
        { status: 200, body: liveMapping(routeName, [cname]) },
      ],
      [`POST ${collection}`]: [
        { status: 409, body: { error: { message: "already exists" } } },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.reconcile(reconcileInput(undefined))
    );

    expect(success(exit)).toEqual({ ...props, resourceRecords: [cname] });
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "GET",
      "POST",
      "GET",
    ]);
  });

  test("refuses a domain another route already maps, without overwriting it", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 404 },
        { status: 200, body: liveMapping("someone-else") },
      ],
      [`POST ${collection}`]: [{ status: 409 }],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.reconcile(reconcileInput(undefined))
    );

    expect(failure(exit)).toContain("CloudRunDomainMappingConflict");
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "GET",
      "POST",
      "GET",
    ]);
  });

  test("refuses an existing mapping for another route that this stack never owned", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping("someone-else") },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.reconcile(
        reconcileInput({ ...ourAttributes, routeName: "previous-route" })
      )
    );

    expect(failure(exit)).toContain("someone-else");
    expect(fake.calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  test("recreates its own mapping when the route changes", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping("previous-route") },
        { status: 404 },
      ],
      [`DELETE ${mappingUrl}`]: [{ status: 200, body: { status: "Success" } }],
      [`POST ${collection}`]: [{ status: 200, body: liveMapping(routeName) }],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.reconcile(
        reconcileInput({ ...ourAttributes, routeName: "previous-route" })
      )
    );

    expect(success(exit)).toEqual(ourAttributes);
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "GET",
      "DELETE",
      "GET",
      "POST",
    ]);
  });

  test("reads the published DNS records of its own mapping", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping(routeName, [cname]) },
      ],
    });

    const { exit, logs } = await runProvider(fake, (provider) =>
      provider.read
        ? provider.read(readInput(ourAttributes))
        : Effect.die("no read")
    );

    const read = success(exit);
    expect(read).toEqual({ ...props, resourceRecords: [cname] });
    expect(read !== undefined && Unowned.is(read)).toBe(false);
    expect(logs.some((line) => line.includes(cname.rrdata))).toBe(true);
  });

  test("reports a mapping for another route as unowned", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping("someone-else") },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.read
        ? provider.read(readInput(undefined))
        : Effect.die("no read")
    );

    const read = success(exit);
    expect(read !== undefined && Unowned.is(read)).toBe(true);
  });

  test("reads a missing mapping as absent", async () => {
    const fake = fakeCloudRun({ [`GET ${mappingUrl}`]: [{ status: 404 }] });

    const { exit } = await runProvider(fake, (provider) =>
      provider.read
        ? provider.read(readInput(ourAttributes))
        : Effect.die("no read")
    );

    expect(success(exit)).toBeUndefined();
  });

  test("deletes its own mapping and waits until reads no longer find it", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping(routeName) },
        { status: 200, body: liveMapping(routeName) },
        { status: 404 },
      ],
      [`DELETE ${mappingUrl}`]: [{ status: 200, body: { status: "Success" } }],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.delete(deleteInput(ourAttributes))
    );

    success(exit);
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "GET",
      "DELETE",
      "GET",
      "GET",
    ]);
  });

  test("treats a mapping that disappears before its delete as gone", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping(routeName) },
        { status: 404 },
      ],
      [`DELETE ${mappingUrl}`]: [{ status: 404 }],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.delete(deleteInput(ourAttributes))
    );

    success(exit);
    expect(fake.calls.map(({ method }) => method)).toEqual(["GET", "DELETE"]);
  });

  test("skips the delete of an absent mapping", async () => {
    const fake = fakeCloudRun({ [`GET ${mappingUrl}`]: [{ status: 404 }] });

    const { exit } = await runProvider(fake, (provider) =>
      provider.delete(deleteInput(ourAttributes))
    );

    success(exit);
    expect(fake.calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  test("never deletes a mapping that now routes elsewhere", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping("someone-else") },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.delete(deleteInput(ourAttributes))
    );

    success(exit);
    expect(fake.calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  test("retries a transient Cloud Run failure", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 503 },
        { status: 429 },
        { status: 200, body: liveMapping(routeName, [cname]) },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.read
        ? provider.read(readInput(ourAttributes))
        : Effect.die("no read")
    );

    expect(success(exit)).toEqual({ ...props, resourceRecords: [cname] });
    expect(fake.calls).toHaveLength(3);
  });

  test("fails a refused request with the API's reason and without the token", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [{ status: 404 }],
      [`POST ${collection}`]: [
        {
          status: 403,
          body: { error: { message: "Caller is not authorized" } },
        },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.reconcile(reconcileInput(undefined))
    );

    const pretty = failure(exit);
    expect(pretty).toContain("Caller is not authorized");
    expect(pretty).not.toContain(accessToken);
  });

  test("plans a replacement for a new domain, project or region, and an update for a new route", async () => {
    const fake = fakeCloudRun({});
    const plan = (news: CloudRunDomainMappingProps) =>
      runProvider(fake, (provider) =>
        provider.diff
          ? provider.diff({
              id: "WebhooksDomainMapping",
              fqn: "WebhooksDomainMapping",
              instanceId: "inst-1",
              olds: props,
              news,
              oldBindings: [],
              newBindings: [],
              output: ourAttributes,
            })
          : Effect.die("no diff")
      ).then(({ exit }) => success(exit));

    expect(await plan({ ...props, domain: "hooks.example.com" })).toEqual({
      action: "replace",
      deleteFirst: false,
    });
    expect(await plan({ ...props, region: "europe-west4" })).toEqual({
      action: "replace",
      deleteFirst: true,
    });
    expect(await plan({ ...props, routeName: "other" })).toBeUndefined();
    expect(fake.calls).toEqual([]);
  });
  test("never moves a mapping it adopted or whose record drifted to another route", async () => {
    const answers = {
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping("someone-else") },
      ],
    };
    const foreignRecord = { ...ourAttributes, routeName: "someone-else" };

    const adopted = fakeCloudRun(answers);
    const adoptedRun = await runProvider(adopted, (provider) =>
      provider.reconcile({ ...reconcileInput(foreignRecord), olds: undefined })
    );
    const drifted = fakeCloudRun(answers);
    const driftedRun = await runProvider(drifted, (provider) =>
      provider.reconcile(reconcileInput(foreignRecord, props))
    );

    expect(failure(adoptedRun.exit)).toContain("CloudRunDomainMappingConflict");
    expect(failure(driftedRun.exit)).toContain("CloudRunDomainMappingConflict");
    expect(
      [...adopted.calls, ...drifted.calls].map(({ method }) => method)
    ).toEqual(["GET", "GET"]);
  });

  test("never deletes a mapping recorded for a route this stack did not declare", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping("someone-else") },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.delete(
        deleteInput({ ...ourAttributes, routeName: "someone-else" })
      )
    );

    success(exit);
    expect(fake.calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  test("stops waiting for its delete when another route takes the domain", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: liveMapping(routeName) },
        { status: 200, body: liveMapping("someone-else") },
      ],
      [`DELETE ${mappingUrl}`]: [{ status: 200, body: { status: "Success" } }],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.delete(deleteInput(ourAttributes))
    );

    success(exit);
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "GET",
      "DELETE",
      "GET",
    ]);
  });

  test("treats a terminating mapping as going away", async () => {
    const reading = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: terminatingMapping(routeName) },
      ],
    });
    const readRun = await runProvider(reading, (provider) =>
      provider.read
        ? provider.read(readInput(ourAttributes))
        : Effect.die("no read")
    );

    const deleting = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: terminatingMapping(routeName) },
        { status: 404 },
      ],
    });
    const deleteRun = await runProvider(deleting, (provider) =>
      provider.delete(deleteInput(ourAttributes))
    );

    const creating = fakeCloudRun({
      [`GET ${mappingUrl}`]: [
        { status: 200, body: terminatingMapping("someone-else") },
        { status: 404 },
      ],
      [`POST ${collection}`]: [{ status: 200, body: liveMapping(routeName) }],
    });
    const createRun = await runProvider(creating, (provider) =>
      provider.reconcile(reconcileInput(undefined))
    );

    expect(success(readRun.exit)).toBeUndefined();
    success(deleteRun.exit);
    expect(deleting.calls.map(({ method }) => method)).toEqual(["GET", "GET"]);
    expect(success(createRun.exit)).toEqual(ourAttributes);
    expect(creating.calls.map(({ method }) => method)).toEqual([
      "GET",
      "GET",
      "POST",
    ]);
  });

  test("keeps Cloud Run's conflict reason when a 409 cannot be read back", async () => {
    const fake = fakeCloudRun({
      [`GET ${mappingUrl}`]: [{ status: 404 }],
      [`POST ${collection}`]: [
        { status: 409, body: { error: { message: "mapping already exists" } } },
      ],
    });

    const { exit } = await runProvider(fake, (provider) =>
      provider.reconcile(reconcileInput(undefined))
    );

    expect(failure(exit)).toContain("mapping already exists");
  });

  test("plans a replacement for a moved domain while the route is unresolved", async () => {
    const fake = fakeCloudRun({});
    const { exit } = await runProvider(fake, (provider) =>
      provider.diff
        ? provider.diff({
            id: "WebhooksDomainMapping",
            fqn: "WebhooksDomainMapping",
            instanceId: "inst-1",
            olds: props,
            news: {
              ...props,
              domain: "hooks.example.com",
              routeName: Effect.succeed("replaced-service"),
            },
            oldBindings: [],
            newBindings: [],
            output: ourAttributes,
          })
        : Effect.die("no diff")
    );

    expect(success(exit)).toEqual({ action: "replace", deleteFirst: false });
  });
});

describe("CloudRunDomainMapping registration", () => {
  test("registers the provider on the workspace stack", async () => {
    const platform = Layer.mergeAll(
      PlatformServices,
      FetchHttpClient.layer,
      layerNonInteractive(),
      Layer.provide(AlchemyContextLive, PlatformServices),
      Layer.provide(AuthProvidersLive, PlatformServices),
      Layer.provide(ProfileStoreLive, PlatformServices),
      Layer.provide(CredentialsStoreLive, PlatformServices)
    );
    const found = await Effect.runPromise(
      tryFindProviderByType(CloudRunDomainMapping.Type).pipe(
        Effect.map(Option.isSome),
        Effect.provide(workspaceStack.providers.pipe(Layer.provide(platform))),
        provideFreshArtifactStore,
        Effect.provide(platform),
        Effect.provideService(Stage, "sandbox"),
        Effect.provideService(Stack.Stack, testStack),
        Effect.scoped
      )
    );
    expect(found).toBe(true);
  });
});
