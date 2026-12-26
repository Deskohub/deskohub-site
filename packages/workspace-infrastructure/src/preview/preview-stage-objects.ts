// The object operations every preview stage state store shares.
//
// A stage is one stack's PR folder in the shared preview state bucket,
// `${stack}/${environmentId}/`, and may hold only the store's fixed rows and
// the stage's deploy lease. Every request goes through the injected
// transport to a Cloud Storage JSON API URL built from fixed constants and
// the validated PR number. Each request is bounded in time and size, refuses
// redirects and fails with the store's fixed message for any doubt:
//
// - one complete listing of the stage folder, sized for the rows and the
//   lease, which must hold nothing else;
// - a read of an object at the generation a listing named;
// - uploads and deletes, each conditional on a generation;
// - the stage's lease, written and deleted only at the generation held.
//
// The row policy, and with it which uploads and deletes may run, stays
// with each store.

import {
  previewEnvironmentResources,
  previewEnvironmentState,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  accessTokenPattern,
  generationPattern,
  readBoundedBody,
} from "@deskohub/workspace-cloud-run/preview-provider";
import type { WriteCondition } from "alchemy/State/BucketState";
import { StateStoreError } from "alchemy/State/State";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** Sends one request; the store builds every URL and option. */
export type StageRequest = (
  url: string,
  init: RequestInit
) => Promise<Response>;

/** The PR whose stage a store owns, and how it reaches Cloud Storage. */
export interface StageAccess {
  readonly prNumber: number;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: StageRequest;
}

export type StageFailure =
  | "scope"
  | "unreadable"
  | "foreign"
  | "malformed"
  | "changing"
  | "unwritable"
  | "conflict"
  | "closed"
  | "undeletable";

export type StageFailures = Readonly<Record<StageFailure, string>>;

const storageApi = "https://storage.googleapis.com/storage/v1";
const uploadApi = "https://storage.googleapis.com/upload/storage/v1";

/** One request, body included; the lease lives 60 s and renews every 20 s. */
const requestTimeout = Duration.seconds(15);

const maxListingBytes = 16 * 1024;
const maxMetadataBytes = 4 * 1024;
const maxLeaseBytes = 1024;
export const maxRowBytes = 256 * 1024;

/** A top-level Alchemy ID: its key needs no FQN encoding. */
export const logicalIdPattern = /^[A-Z][A-Za-z0-9]{0,127}$/;

const Generation = Schema.String.check(Schema.isPattern(generationPattern));
const strict = { onExcessProperty: "error" } as const;

const decodeListing = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      items: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ name: Schema.String, generation: Generation })
        )
      ),
    })
  ),
  strict
);

export const decodeLease = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ token: Schema.NonEmptyString, expiresAt: Schema.Finite })
  ),
  strict
);

/** A row's status, FQN and logical ID, which must be the row's own. */
export const rowDecoder = (
  logicalId: string,
  status: Schema.Codec<string> = Schema.String
) =>
  Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        status,
        fqn: Schema.Literal(logicalId),
        logicalId: Schema.Literal(logicalId),
      })
    )
  );

/** A row's whole JSON value, for comparing one value with another. */
const RowObject = Schema.fromJsonString(Schema.JsonObject);
export type RowObject = typeof RowObject.Type;
export const decodeRowObject = Schema.decodeUnknownOption(RowObject);
export const decodeEdges = Schema.decodeUnknownOption(
  Schema.Array(Schema.String)
);

const decodeObjectMetadata = (bucket: string, name: string) =>
  Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        bucket: Schema.Literal(bucket),
        name: Schema.Literal(name),
        generation: Generation,
      })
    ),
    strict
  );

const utf8 = new TextDecoder("utf-8", { fatal: true });
export const byteLength = (text: string) =>
  new TextEncoder().encode(text).byteLength;

/** A valid PR number, a redacted bearer token and a transport. */
export const isStageAccess = ({
  prNumber,
  accessToken,
  request,
}: StageAccess) =>
  Number.isSafeInteger(prNumber) &&
  prNumber > 0 &&
  Redacted.isRedacted(accessToken) &&
  accessTokenPattern.test(String(Redacted.value(accessToken))) &&
  request instanceof Function;

/** Exactly `ids`, each at a canonical generation, or nothing. */
export const receiptGenerations = (
  ids: ReadonlyArray<string>,
  generations: Readonly<Record<string, string>> | undefined
) => {
  const decoded = Schema.decodeUnknownOption(
    Schema.Struct(Object.fromEntries(ids.map((id) => [id, Generation]))),
    strict
  )(generations);
  if (Option.isNone(decoded)) return;
  // Symbol keys escape the struct's excess-property check.
  if (Reflect.ownKeys(generations ?? {}).length !== ids.length) return;
  return new Map(Object.entries(decoded.value));
};

/**
 * The bucket, stage folder, lease and row keys of one PR's stage of
 * `stack`. Throws for duplicate or non-top-level logical IDs.
 */
export const stageKeys = (
  stack: string,
  logicalIds: ReadonlyArray<string>,
  prNumber: number
) => {
  if (
    new Set(logicalIds).size !== logicalIds.length ||
    !logicalIds.every((id) => logicalIdPattern.test(id))
  ) {
    throw new Error("invalid logical IDs");
  }
  const { environment_id: stage } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const prefix = `${stack}/${stage}/`;
  return {
    bucket: previewEnvironmentState.bucket,
    prefix,
    leaseKey: `${prefix}__lease__.json`,
    rowKeys: new Map(
      logicalIds.map((logicalId) => [logicalId, `${prefix}${logicalId}.json`])
    ),
  };
};

export type StageKeys = ReturnType<typeof stageKeys>;

interface Answer {
  readonly status: number;
  readonly generation: string | null;
  readonly text: string | undefined;
}

/** A new generation, or the status of a refused write. */
export type UploadResult =
  | { readonly written: string }
  | { readonly status: number };

interface Exchange {
  readonly method: "GET" | "POST" | "DELETE";
  readonly url: string;
  readonly body?: string;
  readonly maxBytes: number;
  readonly reason: StageFailure;
}

export interface StageObjectsOptions {
  readonly failures: StageFailures;
  readonly userAgent: string;
  readonly keys: StageKeys;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: StageRequest;
}

/** The stage's bounded object operations and its lease. */
export const makeStageObjects = ({
  failures,
  userAgent,
  keys,
  accessToken,
  request,
}: StageObjectsOptions) => {
  const failure = (reason: StageFailure) =>
    new StateStoreError({ message: failures[reason] });
  const bucketPath = `b/${encodeURIComponent(keys.bucket)}/o`;
  const objectUrl = (key: string, query: URLSearchParams) =>
    `${storageApi}/${bucketPath}/${encodeURIComponent(key)}?${query}`;

  /** One bounded, redirect-free request. Any doubt fails with `reason`. */
  const exchange = ({ method, url, body, maxBytes, reason }: Exchange) =>
    Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers({
          Authorization: `Bearer ${Redacted.value(accessToken)}`,
          "User-Agent": userAgent,
        });
        const init: RequestInit = {
          method,
          headers,
          redirect: "error",
          signal,
        };
        if (body !== undefined) {
          headers.set("Content-Type", "application/json");
          init.body = body;
        }
        const response = await request(url, init);
        if (
          !(response instanceof Response) ||
          response.redirected ||
          (response.status >= 300 && response.status < 400)
        ) {
          await response?.body?.cancel().catch(() => undefined);
          throw new Error("redirected");
        }
        const bytes = await readBoundedBody(response, maxBytes, signal);
        let text: string | undefined;
        try {
          text = utf8.decode(bytes);
        } catch {
          text = undefined;
        }
        return {
          status: response.status,
          generation: response.headers.get("x-goog-generation"),
          text,
        } satisfies Answer;
      },
      catch: () => failure(reason),
    }).pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(failure(reason)),
      })
    );

  const rowKeys = new Set(keys.rowKeys.values());
  const allowedKey = (key: string) => key === keys.leaseKey || rowKeys.has(key);

  const stageObjects = Effect.fn("PreviewStageObjects.stageObjects")(function* (
    answer: Answer
  ) {
    // A continued listing, or any field beyond the items, is not the whole stage.
    const listing =
      answer.status === 200 ? decodeListing(answer.text) : Option.none();
    if (Option.isNone(listing)) return yield* failure("unreadable");
    const objects = new Map<string, string>();
    for (const { name, generation } of listing.value.items ?? []) {
      if (objects.has(name)) return yield* failure("unreadable");
      objects.set(name, generation);
    }
    return objects;
  });

  /** The stage's objects by name and generation, from one complete listing. */
  const listed = Effect.suspend(() => {
    const query = new URLSearchParams({
      prefix: keys.prefix,
      // Leave space beyond all rows and the lease. A valid stage must
      // never fill the page, even on a provider that paginates at capacity.
      maxResults: String(keys.rowKeys.size + 2),
      fields: "items(name,generation),nextPageToken",
    });
    return exchange({
      method: "GET",
      url: `${storageApi}/${bucketPath}?${query}`,
      maxBytes: maxListingBytes,
      reason: "unreadable",
    }).pipe(Effect.flatMap(stageObjects));
  });

  // Keep the unfiltered listing private. An unexpected row must stop
  // stage work but cannot prevent a lease owner from relinquishing its
  // own generation. Never hand a subset of the rows to a state reader.
  const list = Effect.gen(function* () {
    const objects = yield* listed;
    for (const name of objects.keys()) {
      if (!allowedKey(name)) return yield* failure("foreign");
    }
    return objects;
  });
  const leaseGeneration = listed.pipe(
    Effect.map((objects) => objects.get(keys.leaseKey))
  );

  /** An object's text at exactly the generation a listing named. */
  const readAt = Effect.fn("PreviewStageObjects.readAt")(function* (
    key: string,
    generation: string
  ) {
    const answer = yield* exchange({
      method: "GET",
      url: objectUrl(key, new URLSearchParams({ alt: "media", generation })),
      maxBytes: key === keys.leaseKey ? maxLeaseBytes : maxRowBytes,
      reason: "unreadable",
    });
    // The listing named this generation; losing it means the stage moved.
    if (answer.status === 404) return yield* failure("changing");
    if (answer.status !== 200) return yield* failure("unreadable");
    if (answer.generation !== generation) return yield* failure("changing");
    return answer.text;
  });

  const upload = (key: string, body: string, ifGenerationMatch: string) =>
    exchange({
      method: "POST",
      url: `${uploadApi}/${bucketPath}?${new URLSearchParams({
        uploadType: "media",
        name: key,
        ifGenerationMatch,
        fields: "bucket,name,generation",
      })}`,
      body,
      maxBytes: maxMetadataBytes,
      reason: "unwritable",
    }).pipe(
      Effect.flatMap((answer): Effect.Effect<UploadResult, StateStoreError> => {
        if (answer.status !== 200)
          return Effect.succeed({ status: answer.status });
        const metadata = decodeObjectMetadata(keys.bucket, key)(answer.text);
        return Option.isSome(metadata)
          ? Effect.succeed({ written: metadata.value.generation })
          : Effect.fail(failure("unwritable"));
      })
    );

  /** Deletes `key` only at `generation`; answers the response status. */
  const deleteAt = (key: string, generation: string) =>
    exchange({
      method: "DELETE",
      url: objectUrl(
        key,
        new URLSearchParams({ ifGenerationMatch: generation })
      ),
      maxBytes: maxMetadataBytes,
      reason: "undeletable",
    }).pipe(Effect.map((answer) => answer.status));

  // Separate from any row lock. A lease renewal can proceed during row
  // uploads, but must settle before a provider uses its generation.
  const leaseAccess = Semaphore.makeUnsafe(1);
  let lease: { generation: string; expiresAt: number } | undefined;

  const leasePrecondition = (condition: WriteCondition | undefined) => {
    if (!condition) return;
    if ("ifAbsent" in condition)
      return condition.ifAbsent === true ? "0" : undefined;
    return generationPattern.test(condition.ifVersion)
      ? condition.ifVersion
      : undefined;
  };

  const writeLease = Effect.fn("PreviewStageObjects.writeLease")(function* (
    body: string,
    condition: WriteCondition | undefined
  ) {
    const ifGenerationMatch = leasePrecondition(condition);
    const decoded = decodeLease(body);
    if (
      !ifGenerationMatch ||
      byteLength(body) > maxLeaseBytes ||
      Option.isNone(decoded)
    ) {
      return yield* failure("scope");
    }
    // The engine can try to reclaim a lapsed lease during a guarded call.
    // Once we own the lease, losing continuity invalidates our evidence.
    // Acquisition of an already expired lease is still conditional as usual.
    if (
      lease &&
      (lease.generation !== ifGenerationMatch ||
        lease.expiresAt <= (yield* Clock.currentTimeMillis))
    ) {
      return yield* failure("changing");
    }
    lease = undefined;
    const result = yield* upload(keys.leaseKey, body, ifGenerationMatch);
    if ("written" in result) {
      lease = {
        generation: result.written,
        expiresAt: decoded.value.expiresAt,
      };
      return result.written;
    }
    // Another deploy holds or moved the lease: BucketState decides.
    if (result.status === 412) return undefined;
    return yield* failure("unwritable");
  }, leaseAccess.withPermits(1));

  const deleteLease = Effect.fn("PreviewStageObjects.deleteLease")(function* (
    ifVersion: string | undefined
  ) {
    // Release only the generation the engine holds.
    if (ifVersion === undefined || !generationPattern.test(ifVersion)) {
      return yield* failure("scope");
    }
    lease = undefined;
    const status = yield* deleteAt(keys.leaseKey, ifVersion);
    // Gone already, or another generation: BucketState's contract is to succeed.
    if (![200, 204, 404, 412].includes(status)) {
      return yield* failure("undeletable");
    }
  }, leaseAccess.withPermits(1));

  /** Whether `current` lists the lease this store wrote, unexpired at `now`. */
  const holdsLease = (current: ReadonlyMap<string, string>, now: number) =>
    lease !== undefined &&
    current.get(keys.leaseKey) === lease.generation &&
    lease.expiresAt > now;

  // BucketState can reuse a recent check across provider I/O. Wait for
  // any renewal and check its actual generation before dispatching a row
  // write. Release the permit so uploads and lease renewals can overlap.
  const requireLease = Effect.fn("PreviewStageObjects.requireLease")(function* (
    open: () => boolean
  ) {
    if (!open() || !lease) return yield* failure("changing");
    const current = yield* list;
    const now = yield* Clock.currentTimeMillis;
    if (!open() || !holdsLease(current, now)) return yield* failure("changing");
  }, leaseAccess.withPermit);

  return {
    failure,
    requireLease,
    allowedKey,
    list,
    leaseGeneration,
    readAt,
    upload,
    deleteAt,
    leaseAccess,
    writeLease,
    deleteLease,
    holdsLease,
    /** Whether this store wrote the lease it last saw and has not released it. */
    hasLease: () => lease !== undefined,
  };
};

export type StageObjects = ReturnType<typeof makeStageObjects>;
