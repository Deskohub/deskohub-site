// The create-only Alchemy state store behind a PR's first preview deploys.
//
// One store owns one stack's stage of the shared preview state bucket,
// `${stack}/${environmentId}/`, which may hold only the store's fixed rows
// and the stage's deploy lease. The store is Alchemy's own bucket state over
// a narrowed object backend: every request goes through the injected
// transport to a Cloud Storage JSON API URL built from fixed constants and
// the validated PR number, and only these operations exist:
//
// - one complete listing of the stage folder, sized for the rows and the
//   lease, which must hold nothing else;
// - a read of a row or the lease, at the generation that listing named;
// - lease writes and deletes, each conditional on a generation;
// - row writes: each row's first write only creates it
//   (`ifGenerationMatch=0`) and each later one replaces exactly the
//   generation this store last wrote for that row.
//
// So the store never changes a row it did not create, never deletes a row,
// and never touches stack outputs, other keys, the parent folder, the
// bucket, its IAM policy or another stack. Writes of distinct rows may run
// together; each keeps its own generation. A row write that overlaps another
// write of the same row, conflicts, fails, is refused or ends without a clear
// answer closes every row write and confirmation for the store's lifetime,
// and nothing is retried here. Errors carry fixed messages only.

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
import {
  type BucketObjects,
  makeBucketState,
  type WriteCondition,
} from "alchemy/State/BucketState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

/** Sends one request; the store builds every URL and option. */
export type FirstCreateStateRequest = (
  url: string,
  init: RequestInit
) => Promise<Response>;

export interface FirstCreateStateOptions {
  readonly prNumber: number;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: FirstCreateStateRequest;
}

export type FirstCreateFailure =
  | "scope"
  | "unreadable"
  | "foreign"
  | "malformed"
  | "changing"
  | "unwritable"
  | "conflict"
  | "closed"
  | "undeletable";

/** What one store owns, fixed by its module rather than by its caller. */
export interface FirstCreateStateSpec {
  /** Alchemy's store id. */
  readonly id: string;
  readonly userAgent: string;
  /** The fixed message of each failure. */
  readonly failures: Readonly<Record<FirstCreateFailure, string>>;
  readonly stack: string;
  /** The top-level logical IDs whose rows the stage may hold. */
  readonly logicalIds: ReadonlyArray<string>;
}

export interface FirstCreateChecks {
  /**
   * Whether this store just wrote `logicalId`'s row as `creating`, still
   * holds a live lease, and a fresh listing shows the row, the lease and
   * every other row at the generations this store accounts for.
   */
  readonly ownsPending: (
    logicalId: string
  ) => Effect.Effect<boolean, StateStoreError>;
  /**
   * Each row's generation, once every row this store owns stands settled as
   * `created` by its own writes and no write failed.
   */
  readonly confirmed: () => Readonly<Record<string, string>> | undefined;
}

const storageApi = "https://storage.googleapis.com/storage/v1";
const uploadApi = "https://storage.googleapis.com/upload/storage/v1";

/** One request, body included; the lease lives 60 s and renews every 20 s. */
const requestTimeout = Duration.seconds(15);

const maxListingBytes = 16 * 1024;
const maxMetadataBytes = 4 * 1024;
const maxLeaseBytes = 1024;
const maxRowBytes = 256 * 1024;

/** A top-level Alchemy ID: its key needs no FQN encoding. */
const logicalIdPattern = /^[A-Z][A-Za-z0-9]{0,127}$/;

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

const decodeLease = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ token: Schema.NonEmptyString, expiresAt: Schema.Finite })
  ),
  strict
);

const rowDecoder = (logicalId: string) =>
  Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        status: Schema.String,
        fqn: Schema.Literal(logicalId),
        logicalId: Schema.Literal(logicalId),
      })
    )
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
const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

interface Answer {
  readonly status: number;
  readonly generation: string | null;
  readonly text: string | undefined;
}

/** A new generation, or the status of a refused write. */
type UploadResult = { readonly written: string } | { readonly status: number };

interface Exchange {
  readonly method: "GET" | "POST" | "DELETE";
  readonly url: string;
  readonly body?: string;
  readonly maxBytes: number;
  readonly reason: FirstCreateFailure;
}

type Cursor =
  | "unwritten"
  | { readonly generation: string; readonly status: string };

interface Row {
  readonly logicalId: string;
  readonly decode: ReturnType<typeof rowDecoder>;
  /** Unwritten until the first create succeeds, then this store's last write. */
  cursor: Cursor;
  writing: boolean;
}

/** The bucket, stage folder, lease and row keys of one PR's stage. */
const stageScope = (
  { stack, logicalIds }: FirstCreateStateSpec,
  prNumber: number
) => {
  if (
    logicalIds.length === 0 ||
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

type StageScope = ReturnType<typeof stageScope>;

const objectBackend = (
  spec: FirstCreateStateSpec,
  scope: StageScope,
  { accessToken, request }: Omit<FirstCreateStateOptions, "prNumber">
) => {
  const failure = (reason: FirstCreateFailure) =>
    new StateStoreError({ message: spec.failures[reason] });
  const bucketPath = `b/${encodeURIComponent(scope.bucket)}/o`;
  const objectUrl = (key: string, query: URLSearchParams) =>
    `${storageApi}/${bucketPath}/${encodeURIComponent(key)}?${query}`;

  /** One bounded, redirect-free request. Any doubt fails with `reason`. */
  const exchange = ({ method, url, body, maxBytes, reason }: Exchange) =>
    Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers({
          Authorization: `Bearer ${Redacted.value(accessToken)}`,
          "User-Agent": spec.userAgent,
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

  const rows = new Map<string, Row>(
    [...scope.rowKeys].map(([logicalId, key]) => [
      key,
      {
        logicalId,
        decode: rowDecoder(logicalId),
        cursor: "unwritten",
        writing: false,
      },
    ])
  );
  const allowedKey = (key: string) => key === scope.leaseKey || rows.has(key);

  /** The stage's objects by name and generation, from one complete listing. */
  const listStage = Effect.gen(function* () {
    const query = new URLSearchParams({
      prefix: scope.prefix,
      // Every row and the lease fit; one more object continues the listing.
      maxResults: String(rows.size + 1),
      fields: "items(name,generation),nextPageToken",
    });
    const answer = yield* exchange({
      method: "GET",
      url: `${storageApi}/${bucketPath}?${query}`,
      maxBytes: maxListingBytes,
      reason: "unreadable",
    });
    // A continued listing, or any field beyond the items, is not the whole stage.
    const listing =
      answer.status === 200 ? decodeListing(answer.text) : Option.none();
    if (Option.isNone(listing)) return yield* failure("unreadable");
    const objects = new Map<string, string>();
    for (const { name, generation } of listing.value.items ?? []) {
      if (!allowedKey(name)) return yield* failure("foreign");
      if (objects.has(name)) return yield* failure("unreadable");
      objects.set(name, generation);
    }
    return objects;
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
        const metadata = decodeObjectMetadata(scope.bucket, key)(answer.text);
        return Option.isSome(metadata)
          ? Effect.succeed({ written: metadata.value.generation })
          : Effect.fail(failure("unwritable"));
      })
    );

  const validContents = (key: string, text: string) => {
    const row = rows.get(key);
    return row
      ? Option.isSome(row.decode(text))
      : Option.isSome(decodeLease(text));
  };

  const read = Effect.fn("PreviewFirstCreateState.read")(function* (
    key: string
  ) {
    if (!allowedKey(key)) return yield* failure("scope");
    const generation = (yield* listStage).get(key);
    if (generation === undefined) return undefined;
    const answer = yield* exchange({
      method: "GET",
      url: objectUrl(key, new URLSearchParams({ alt: "media", generation })),
      maxBytes: key === scope.leaseKey ? maxLeaseBytes : maxRowBytes,
      reason: "unreadable",
    });
    // The listing named this generation; losing it means the stage moved.
    if (answer.status === 404) return yield* failure("changing");
    if (answer.status !== 200) return yield* failure("unreadable");
    if (answer.generation !== generation) return yield* failure("changing");
    const { text } = answer;
    if (text === undefined || !validContents(key, text)) {
      return yield* failure("malformed");
    }
    return { text, version: generation };
  });

  let lease: { generation: string; expiresAt: number } | undefined;
  const writeLease = Effect.fn("PreviewFirstCreateState.writeLease")(function* (
    body: string,
    condition: WriteCondition | undefined
  ) {
    if (condition === undefined) return yield* failure("scope");
    const decoded = decodeLease(body);
    const ifGenerationMatch =
      "ifAbsent" in condition ? "0" : condition.ifVersion;
    if (
      !("ifAbsent" in condition
        ? condition.ifAbsent === true
        : generationPattern.test(ifGenerationMatch)) ||
      byteLength(body) > maxLeaseBytes ||
      Option.isNone(decoded)
    ) {
      return yield* failure("scope");
    }
    lease = undefined;
    const result = yield* upload(scope.leaseKey, body, ifGenerationMatch);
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
  });

  // Distinct row uploads may overlap. An ownership check needs every
  // generation confirmed, so it takes all permits during its listing.
  // Lease renewals remain independent.
  const rowAccess = Semaphore.makeUnsafe(rows.size);

  // Any doubt about any row closes every row write and confirmation.
  let closed = false;

  const writeRow = (
    row: Row,
    key: string,
    body: string,
    condition: WriteCondition | undefined
  ) =>
    Effect.suspend(() => {
      if (closed) return Effect.fail(failure("closed"));
      const { cursor } = row;
      const decoded = row.decode(body);
      // Alchemy writes rows unconditionally; the store owns their
      // conditions. Two writes of one row would race for one generation.
      if (
        row.writing ||
        condition !== undefined ||
        byteLength(body) > maxRowBytes ||
        Option.isNone(decoded)
      ) {
        closed = true;
        return Effect.fail(failure(row.writing ? "closed" : "scope"));
      }
      row.writing = true;
      return Effect.suspend(() =>
        closed
          ? Effect.fail(failure("closed"))
          : upload(key, body, cursor === "unwritten" ? "0" : cursor.generation)
      ).pipe(
        Effect.flatMap((result) =>
          "written" in result
            ? Effect.succeed(result.written)
            : Effect.fail(
                failure(result.status === 412 ? "conflict" : "unwritable")
              )
        ),
        Effect.tap((generation) =>
          Effect.sync(() => {
            row.cursor = { generation, status: decoded.value.status };
          })
        ),
        Effect.onError(() =>
          Effect.sync(() => {
            closed = true;
          })
        ),
        rowAccess.withPermit,
        Effect.onExit((exit) =>
          Effect.sync(() => {
            row.writing = false;
            // Even interruption before taking a permit closes the store.
            if (Exit.isFailure(exit)) closed = true;
          })
        )
      );
    });

  const generationsMatch = (current: ReadonlyMap<string, string>) => {
    for (const [rowKey, row] of rows) {
      const expected =
        row.cursor === "unwritten" ? undefined : row.cursor.generation;
      if (current.get(rowKey) !== expected) return false;
    }
    return true;
  };

  // Check all generations together after the controller reauthorizes the
  // write. A valid controller lease cannot vouch for a GCS lease.
  const ownsPending = (logicalId: string) =>
    Effect.suspend(() => {
      const key = scope.rowKeys.get(logicalId);
      const target = key === undefined ? undefined : rows.get(key);
      if (!target) return Effect.fail(failure("scope"));
      const cursor = target.cursor;
      if (
        closed ||
        !lease ||
        target.writing ||
        cursor === "unwritten" ||
        cursor.status !== "creating"
      ) {
        return Effect.succeed(false);
      }
      return Effect.gen(function* () {
        if (closed || target.writing || target.cursor !== cursor) return false;
        const current = yield* listStage;
        const now = yield* Clock.currentTimeMillis;
        if (
          closed ||
          target.writing ||
          lease === undefined ||
          current.get(scope.leaseKey) !== lease.generation ||
          lease.expiresAt <= now
        )
          return false;
        return generationsMatch(current);
      }).pipe(rowAccess.withPermits(rows.size));
    });

  const confirmed = () => {
    if (closed) return undefined;
    const generations: Record<string, string> = {};
    for (const { logicalId, cursor, writing } of rows.values()) {
      if (writing || cursor === "unwritten" || cursor.status !== "created") {
        return undefined;
      }
      generations[logicalId] = cursor.generation;
    }
    return Object.freeze(generations);
  };

  const objects: BucketObjects = {
    listKeys: (prefix) =>
      prefix === scope.prefix
        ? listStage.pipe(Effect.map((objects) => [...objects.keys()]))
        : Effect.fail(failure("scope")),
    listChildren: () => Effect.fail(failure("scope")),
    read,
    write: (key, body, condition) => {
      if (key === scope.leaseKey) return writeLease(body, condition);
      const row = rows.get(key);
      if (row) return writeRow(row, key, body, condition);
      // A write of any other key is a row this deploy must not hold.
      closed = true;
      return Effect.fail(failure("scope"));
    },
    delete: Effect.fn("PreviewFirstCreateState.deleteLease")(function* (
      key: string,
      ifVersion?: string
    ) {
      // Only the lease is ever deleted, and only at the generation held.
      if (
        key !== scope.leaseKey ||
        ifVersion === undefined ||
        !generationPattern.test(ifVersion)
      ) {
        return yield* failure("scope");
      }
      lease = undefined;
      const answer = yield* exchange({
        method: "DELETE",
        url: objectUrl(
          key,
          new URLSearchParams({ ifGenerationMatch: ifVersion })
        ),
        maxBytes: maxMetadataBytes,
        reason: "undeletable",
      });
      // Gone already, or another generation: BucketState's contract is to succeed.
      if (![200, 204, 404, 412].includes(answer.status)) {
        return yield* failure("undeletable");
      }
    }),
    deleteMany: () => Effect.fail(failure("scope")),
  };
  return { objects, ownsPending, confirmed };
};

/**
 * Alchemy's bucket state for one PR's stage of `spec.stack`, reached only
 * through `request`. Fails with the spec's fixed scope error for an invalid
 * PR number, a token that is not a redacted bearer token, or a missing
 * transport, before any request. The lease is bound to the ambient scope.
 */
export const makeFirstCreateState = (
  spec: FirstCreateStateSpec,
  options: FirstCreateStateOptions
): Effect.Effect<
  StateService & FirstCreateChecks,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> =>
  Effect.suspend(() => {
    const scopeFailure = new StateStoreError({
      message: spec.failures.scope,
    });
    const { prNumber, accessToken, request } = options;
    if (
      !Number.isSafeInteger(prNumber) ||
      prNumber <= 0 ||
      !Redacted.isRedacted(accessToken) ||
      !accessTokenPattern.test(String(Redacted.value(accessToken))) ||
      !(request instanceof Function)
    ) {
      return Effect.fail(scopeFailure);
    }
    return Effect.try({
      try: () => stageScope(spec, prNumber),
      catch: () => scopeFailure,
    }).pipe(
      Effect.flatMap((scope) => {
        const { objects, ownsPending, confirmed } = objectBackend(spec, scope, {
          accessToken,
          request,
        });
        return makeBucketState({
          id: spec.id,
          label: "Cloud Storage",
          objects: Effect.succeed(objects),
        }).pipe(
          Effect.map((service) => ({ ...service, ownsPending, confirmed }))
        );
      })
    );
  });
