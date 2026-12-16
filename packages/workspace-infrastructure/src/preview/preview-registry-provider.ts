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
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** Artifact Registry's global host, as the installed provider calls it. */
export const artifactRegistryOrigin = "https://artifactregistry.googleapis.com";

const requestTimeout = "30 seconds";
const authorizationTimeout = "30 seconds";
const maxRequestBytes = 16 * 1024;
const maxResponseBytes = 64 * 1024;
/** The provider polls every 5 seconds for at most 10 minutes. */
const maxOperationPolls = 150;

const repositoryType =
  "type.googleapis.com/google.devtools.artifactregistry.v1.Repository";
const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const operationName = new RegExp(
  `^projects/(?:${previewSandboxProject}|${previewSandboxProjectNumber})/locations/${previewSandboxRegion}/operations/[A-Za-z0-9_-]{1,128}$`
);
const tokenPattern = /^[\x21-\x7e]+$/;

export interface PreviewRegistryProviderInput {
  /** The PR whose image repository may be created. */
  readonly prNumber: number;
  /** The identity every provider request must carry and Google receives. */
  readonly accessToken: Redacted.Redacted<string>;
  /** The only way out to Google; no global fetch fallback. */
  readonly request: (url: string, init: RequestInit) => Promise<Response>;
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

const notFoundSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.Literal(404),
    status: Schema.Literal("NOT_FOUND"),
  }),
});

const decodeCreateBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(createBodySchema),
  exact
);
const decodeOperation = Schema.decodeUnknownOption(
  Schema.fromJsonString(operationSchema),
  exact
);
const decodeNotFound = Schema.decodeUnknownOption(
  Schema.fromJsonString(notFoundSchema)
);
const decodeToken = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isPattern(tokenPattern))
);

/** Reads at most `limit` bytes of UTF-8; more, or invalid text, refuses. */
const readBounded = (
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Effect.Effect<string, PreviewRegistryRefused> =>
  body === null
    ? Effect.succeed("")
    : Effect.tryPromise({
        try: async (signal) => {
          const reader = body.getReader();
          const stop = () => void reader.cancel().catch(() => undefined);
          signal.addEventListener("abort", stop, { once: true });
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > limit) {
                stop();
                throw refused();
              }
              chunks.push(value);
            }
          } finally {
            signal.removeEventListener("abort", stop);
          }
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        },
        catch: refused,
      });

const jsonResponse = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: { "content-type": "application/json" },
  });

/** Google's NOT_FOUND, without anything from Google's own answer. */
const notFoundResponse = () =>
  jsonResponse(
    404,
    JSON.stringify({
      error: { code: 404, message: "Not found", status: "NOT_FOUND" },
    })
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
  if (
    !(input.request instanceof Function) ||
    !(input.authorize instanceof Function) ||
    !Redacted.isRedacted(input.accessToken)
  ) {
    return undefined;
  }
  const token = decodeToken(Redacted.value(input.accessToken));
  if (Option.isNone(token)) return undefined;
  const target = previewRegistryTarget(input.prNumber);
  if (target === undefined) return undefined;

  const { request: send, authorize } = input;
  const bearer = `Bearer ${token.value}`;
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

  /** Sends one request to Google and reads its bounded answer. */
  const exchange = (
    method: "GET" | "POST",
    url: string,
    body?: string
  ): Effect.Effect<
    { readonly status: number; readonly text: string },
    PreviewRegistryRefused
  > =>
    Effect.tryPromise({
      try: (signal) =>
        send(url, {
          method,
          headers:
            body === undefined
              ? { authorization: bearer, accept: "application/json" }
              : {
                  authorization: bearer,
                  accept: "application/json",
                  "content-type": "application/json",
                },
          body,
          redirect: "error",
          signal,
        }),
      catch: refused,
    }).pipe(
      Effect.flatMap((response) =>
        !(response instanceof Response) ||
        response.redirected ||
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
          ? refuse
          : readBounded(response.body, maxResponseBytes).pipe(
              Effect.map((text) => ({ status: response.status, text }))
            )
      ),
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => refuse,
      })
    );

  /** The repository an operation or readback reports, if it is ours. */
  const createdTime = (value: {
    readonly labels: Readonly<Record<string, string>>;
    readonly createTime: string;
  }) =>
    sameLabels(value.labels, target.labels) && rfc3339.test(value.createTime)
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
    const allowed = yield* Effect.tryPromise({
      try: () => authorize(),
      catch: refused,
    }).pipe(
      Effect.timeoutOrElse({
        duration: authorizationTimeout,
        orElse: () => refuse,
      })
    );
    if (allowed !== true) return yield* refuse;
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
    const request = yield* Effect.try({
      try: () => new Request(resource, init),
      catch: refused,
    });
    const url = yield* Effect.try({
      try: () => new URL(request.url),
      catch: refused,
    });
    const quotaProject = request.headers.get("x-goog-user-project");
    if (
      url.origin !== artifactRegistryOrigin ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      request.headers.get("authorization") !== bearer ||
      (quotaProject !== null && quotaProject !== previewSandboxProject)
    ) {
      return yield* refuse;
    }
    const body = yield* readBounded(request.body, maxRequestBytes);
    const query = [...url.searchParams];
    if (request.method === "GET" && body === "" && url.search === "") {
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
      request.method === "POST" &&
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
