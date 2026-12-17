// The only HTTP route Alchemy's ArtifactRegistry.Repository provider gets
// while it creates one PR's preview image repository. It answers the
// requests that provider makes for a first creation and nothing else:
//
//   1. GET of the PR's canonical repository, each answered by a genuine
//      Google NOT_FOUND;
//   2. one POST that creates exactly that repository with the registered
//      props and Alchemy ownership labels, sent only after a fresh
//      authorization;
//   3. GETs of the one long-running operation that POST returned;
//   4. GETs of the canonical repository that match the operation's result.
//
// Any other request, answer or ordering refuses that request and every
// later one: a present or ambiguous repository, a Conflict, a failed
// operation, drift, a redirect, a timeout, an oversized body or a second
// request while one is in flight. Refusals are generic and never carry the
// token or Google's answer.

import {
  previewEnvironmentResources,
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewRegistryStack,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  decodeNotFound,
  jsonResponse,
  notFoundResponse,
  type PreviewProviderInput,
  previewProviderHttp,
} from "./preview-provider-http";
import { providerTimestampPattern } from "./preview-provider-time";

/** Artifact Registry's global host, as the installed provider calls it. */
export const artifactRegistryOrigin = "https://artifactregistry.googleapis.com";

/** The provider polls every 5 seconds for at most 10 minutes. */
const maxOperationPolls = 150;

const repositoryType =
  "type.googleapis.com/google.devtools.artifactregistry.v1.Repository";
const operationName = new RegExp(
  `^projects/(?:${previewSandboxProject}|${previewSandboxProjectNumber})/locations/${previewSandboxRegion}/operations/[A-Za-z0-9_-]{1,128}$`
);

export interface PreviewRegistryProviderInput extends PreviewProviderInput {
  /** Asked once, just before the single create is sent. */
  readonly authorize: () => Promise<boolean>;
}

export interface PreviewRegistryProvider {
  /** For `FetchHttpClient.Fetch` under the Repository provider. */
  readonly fetch: typeof globalThis.fetch;
  /**
   * The repository's creation time, once a completed create and a later
   * exact readback agree on it; `undefined` before then or after a refusal.
   */
  readonly confirmed: () => string | undefined;
}

/** Every refusal looks the same and carries nothing from either side. */
class PreviewRegistryRefused extends Data.TaggedError(
  "PreviewRegistryRefused"
) {
  override readonly message = "Preview registry request refused";
}

const refused = () => new PreviewRegistryRefused();

/** What the registry stack creates for one PR, or `undefined`. */
const previewRegistryTarget = (prNumber: number) => {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return undefined;
  try {
    const scope = { repositoryId: deskohubRepositoryId, prNumber };
    const props = previewRegistryProps(scope);
    const { environment_id } = previewEnvironmentResources(scope);
    const registry = previewImageRegistry(environment_id);
    if (
      props.repositoryId !== registry.id ||
      props.location !== previewSandboxRegion ||
      props.format !== "DOCKER" ||
      props.mode !== "STANDARD_REPOSITORY" ||
      props.dockerConfig.immutableTags !== true
    ) {
      return undefined;
    }
    // The provider merges Alchemy's ownership labels into the user labels,
    // lowercased as GCP label values require.
    const labels: Readonly<Record<string, string>> = {
      ...props.labels,
      "alchemy-stack": previewRegistryStack.toLowerCase(),
      "alchemy-stage": environment_id,
      "alchemy-id": previewRegistryLogicalId.toLowerCase(),
    };
    const parent = `projects/${previewSandboxProject}/locations/${previewSandboxRegion}`;
    return {
      repositoryId: registry.id,
      name: registry.name,
      registryUri: registry.registryUri,
      parent,
      labels,
      createBody: {
        format: props.format,
        mode: props.mode,
        labels,
        dockerConfig: { immutableTags: true },
        cleanupPolicyDryRun: false,
      },
    };
  } catch {
    return undefined;
  }
};

type Target = NonNullable<ReturnType<typeof previewRegistryTarget>>;

const sameLabels = (
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>
) => {
  const keys = Object.keys(actual);
  return (
    keys.length === Object.keys(expected).length &&
    keys.every(
      (key) => Object.hasOwn(expected, key) && actual[key] === expected[key]
    )
  );
};

const exact = { onExcessProperty: "error" } as const;

const createBodySchema = Schema.Struct({
  format: Schema.Literal("DOCKER"),
  mode: Schema.Literal("STANDARD_REPOSITORY"),
  labels: Schema.Record(Schema.String, Schema.String),
  dockerConfig: Schema.Struct({ immutableTags: Schema.Literal(true) }),
  cleanupPolicyDryRun: Schema.Literal(false),
});

/** The repository fields Google reports; anything else is drift. */
const repositoryFields = (target: Target) => ({
  name: Schema.Literal(target.name),
  format: Schema.Literal("DOCKER"),
  mode: Schema.Literal("STANDARD_REPOSITORY"),
  labels: Schema.Record(Schema.String, Schema.String),
  description: Schema.optionalKey(Schema.Literal("")),
  dockerConfig: Schema.Struct({ immutableTags: Schema.Literal(true) }),
  createTime: Schema.String,
  updateTime: Schema.optionalKey(Schema.String),
  registryUri: Schema.optionalKey(Schema.Literal(target.registryUri)),
  sizeBytes: Schema.optionalKey(Schema.String),
  satisfiesPzs: Schema.optionalKey(Schema.Boolean),
  satisfiesPzi: Schema.optionalKey(Schema.Boolean),
  cleanupPolicyDryRun: Schema.optionalKey(Schema.Literal(false)),
  vulnerabilityScanningConfig: Schema.optionalKey(
    Schema.Struct({
      enablementConfig: Schema.optionalKey(Schema.Literal("INHERITED")),
      enablementState: Schema.optionalKey(Schema.String),
      enablementStateReason: Schema.optionalKey(Schema.String),
      lastEnableTime: Schema.optionalKey(Schema.String),
    })
  ),
});

const operationSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  done: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.Unknown),
  response: Schema.optionalKey(Schema.Unknown),
});

const decodeCreateBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(createBodySchema),
  exact
);
const decodeOperation = Schema.decodeUnknownOption(
  Schema.fromJsonString(operationSchema),
  exact
);
type Phase =
  | { readonly _tag: "Unverified"; readonly absent: boolean }
  | { readonly _tag: "Creating" }
  | {
      readonly _tag: "Operating";
      readonly operation: string;
      readonly polls: number;
    }
  | { readonly _tag: "Created"; readonly createTime: string }
  | { readonly _tag: "Confirmed"; readonly createTime: string }
  | { readonly _tag: "Refused" };

/**
 * A bounded transport for one PR's ArtifactRegistry.Repository create, or
 * `undefined` for an invalid PR, token or callback.
 */
export const previewRegistryProvider = (
  input: PreviewRegistryProviderInput
): PreviewRegistryProvider | undefined => {
  const http = previewProviderHttp(input, refused);
  if (!http || !(input.authorize instanceof Function)) return undefined;
  const { authorize } = input;
  const { incoming, exchange, permission } = http;
  const target = previewRegistryTarget(input.prNumber);
  if (target === undefined) return undefined;

  const repositoryUrl = `${artifactRegistryOrigin}/v1/${target.name}`;
  const createUrl = `${artifactRegistryOrigin}/v1/${target.parent}/repositories?repositoryId=${target.repositoryId}`;
  const decodeRepository = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct(repositoryFields(target))),
    exact
  );
  const decodeCreated = Schema.decodeUnknownOption(
    Schema.Struct({
      "@type": Schema.Literal(repositoryType),
      ...repositoryFields(target),
    }),
    exact
  );

  let phase: Phase = { _tag: "Unverified", absent: false };
  let inFlight = false;

  const refuse = Effect.fail(refused());
  // Read through a call: a concurrent request may refuse mid-exchange.
  const refusedSoFar = () => phase._tag === "Refused";
  /** Moves on after an answer, unless a concurrent request refused. */
  const advance = (next: Phase) =>
    Effect.suspend(() => {
      if (refusedSoFar()) return refuse;
      phase = next;
      return Effect.void;
    });

  /** The repository an operation or readback reports, if it is ours. */
  const createdTime = (value: {
    readonly labels: Readonly<Record<string, string>>;
    readonly createTime: string;
  }) =>
    sameLabels(value.labels, target.labels) &&
    providerTimestampPattern.test(value.createTime)
      ? Option.some(value.createTime)
      : Option.none();

  /** Moves past an operation answer: pending, completed or refused. */
  const settle = Effect.fn("PreviewRegistryProvider.settle")(function* (
    text: string,
    expected: string | undefined
  ) {
    const operation = yield* decodeOperation(text).pipe(
      Option.match({ onNone: () => refuse, onSome: Effect.succeed })
    );
    if (operation.error !== undefined) return yield* refuse;
    const name = operation.name;
    if (
      (expected !== undefined && name !== expected) ||
      (name !== undefined && !operationName.test(name))
    ) {
      return yield* refuse;
    }
    if (operation.done !== true) {
      if (name === undefined || operation.response !== undefined) {
        return yield* refuse;
      }
      const polls = phase._tag === "Operating" ? phase.polls : 0;
      yield* advance({ _tag: "Operating", operation: name, polls });
      return jsonResponse(200, text);
    }
    const created = yield* decodeCreated(operation.response).pipe(
      Option.flatMap(createdTime),
      Option.match({ onNone: () => refuse, onSome: Effect.succeed })
    );
    yield* advance({ _tag: "Created", createTime: created });
    return jsonResponse(200, text);
  });

  const readRepository = Effect.gen(function* () {
    const current = phase;
    if (current._tag === "Unverified") {
      const answer = yield* exchange("GET", repositoryUrl);
      if (answer.status !== 404 || Option.isNone(decodeNotFound(answer.text))) {
        return yield* refuse;
      }
      yield* advance({ _tag: "Unverified", absent: true });
      return notFoundResponse();
    }
    if (current._tag !== "Created" && current._tag !== "Confirmed") {
      return yield* refuse;
    }
    const answer = yield* exchange("GET", repositoryUrl);
    if (answer.status !== 200) return yield* refuse;
    const createTime = yield* decodeRepository(answer.text).pipe(
      Option.flatMap(createdTime),
      Option.filter((time) => time === current.createTime),
      Option.match({ onNone: () => refuse, onSome: Effect.succeed })
    );
    yield* advance({ _tag: "Confirmed", createTime });
    return jsonResponse(200, answer.text);
  });

  const create = Effect.fn("PreviewRegistryProvider.create")(function* (
    body: string
  ) {
    if (phase._tag !== "Unverified" || !phase.absent) return yield* refuse;
    // Single use: no later create, whatever this one's outcome.
    phase = { _tag: "Creating" };
    const requested = yield* decodeCreateBody(body).pipe(
      Option.match({ onNone: () => refuse, onSome: Effect.succeed })
    );
    if (!sameLabels(requested.labels, target.labels)) return yield* refuse;
    yield* permission(authorize);
    if (refusedSoFar()) return yield* refuse;
    const answer = yield* exchange(
      "POST",
      createUrl,
      JSON.stringify(target.createBody)
    );
    // A Conflict is refused here: the provider would catch it and adopt.
    if (answer.status !== 200) return yield* refuse;
    return yield* settle(answer.text, undefined);
  });

  const poll = Effect.gen(function* () {
    if (phase._tag !== "Operating" || phase.polls >= maxOperationPolls) {
      return yield* refuse;
    }
    const { operation } = phase;
    phase = { ...phase, polls: phase.polls + 1 };
    const answer = yield* exchange(
      "GET",
      `${artifactRegistryOrigin}/v1/${operation}`
    );
    if (answer.status !== 200) return yield* refuse;
    return yield* settle(answer.text, operation);
  });

  const handle = Effect.fn("PreviewRegistryProvider.handle")(function* (
    resource: RequestInfo | URL,
    init?: RequestInit
  ) {
    const { url, method, body } = yield* incoming(resource, init);
    if (url.origin !== artifactRegistryOrigin) return yield* refuse;
    const query = [...url.searchParams];
    if (method === "GET" && body === "" && url.search === "") {
      if (url.pathname === `/v1/${target.name}`) return yield* readRepository;
      if (
        phase._tag === "Operating" &&
        url.pathname === `/v1/${phase.operation}`
      ) {
        return yield* poll;
      }
      return yield* refuse;
    }
    if (
      method === "POST" &&
      url.pathname === `/v1/${target.parent}/repositories` &&
      query.length === 1 &&
      query[0]?.[0] === "repositoryId" &&
      query[0]?.[1] === target.repositoryId
    ) {
      return yield* create(body);
    }
    return yield* refuse;
  });

  const fetch = async (resource: RequestInfo | URL, init?: RequestInit) => {
    if (phase._tag === "Refused" || inFlight) {
      phase = { _tag: "Refused" };
      throw refused();
    }
    inFlight = true;
    try {
      const response = await Effect.runPromise(handle(resource, init), {
        signal:
          init?.signal ??
          (resource instanceof Request ? resource.signal : undefined),
      });
      if (refusedSoFar()) throw refused();
      return response;
    } catch {
      phase = { _tag: "Refused" };
      throw refused();
    } finally {
      inFlight = false;
    }
  };

  return {
    fetch: Object.assign(fetch, { preconnect: () => undefined }),
    confirmed: () =>
      phase._tag === "Confirmed" ? phase.createTime : undefined,
  };
};
