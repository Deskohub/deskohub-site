// The Alchemy state store of one PR's registry stack, for its first deploy.
//
// The stage lives in the shared preview state bucket at
// `${previewRegistryStack}/${environmentId}/` and may hold only the image
// repository's row and the stage's deploy lease. This store is Alchemy's own
// bucket state over a narrowed object backend: every request goes through
// the injected transport to a Cloud Storage JSON API URL built from fixed
// constants and the validated PR number, and only these operations exist:
//
// - one complete listing of the stage folder, which must hold nothing but
//   the row and the lease;
// - a read of the row or the lease, at the generation that listing named;
// - lease writes and deletes, each conditional on a generation;
// - row writes: the first only creates the row (`ifGenerationMatch=0`) and
//   each later one replaces exactly the generation this store last wrote.
//
// So the store never changes a row it did not create, never deletes a row,
// and never touches stack outputs, siblings, the parent folder, the bucket,
// its IAM policy or another stack. A row write that conflicts, fails or ends
// without a clear answer closes row writes for the store's lifetime, and
// nothing is retried here. Errors carry fixed messages only.

import {
  previewEnvironmentResources,
  previewEnvironmentState,
  previewRegistryLogicalId,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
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
import { readBoundedBody } from "../bounded-body";

/** Sends one request; the store builds every URL and option. */
export type PreviewRegistryStateRequest = (
  url: string,
  init: RequestInit
) => Promise<Response>;

export interface PreviewRegistryStateOptions {
  readonly prNumber: number;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: PreviewRegistryStateRequest;
}

const storageApi = "https://storage.googleapis.com/storage/v1";
const uploadApi = "https://storage.googleapis.com/upload/storage/v1";
const userAgent = "Deskohub-Workspace-Preview-Registry-State";

/** One request, body included; the lease lives 60 s and renews every 20 s. */
const requestTimeout = Duration.seconds(15);

const maxListingBytes = 16 * 1024;
const maxMetadataBytes = 4 * 1024;
const maxLeaseBytes = 1024;
const maxRowBytes = 256 * 1024;

const generationPattern = /^[1-9][0-9]{0,19}$/;
const accessTokenPattern = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

const failureMessages = {
  scope:
    "The preview registry state store refused an operation outside its PR's registry stage",
  unreadable: "The preview registry state could not be read",
  foreign: "The preview registry stage holds an object its stack does not own",
  malformed: "The preview registry state holds a malformed object",
  changing: "The preview registry state changed while it was read",
  unwritable: "The preview registry state could not be written",
  conflict: "The preview registry row changed outside this deploy",
  closed:
    "Preview registry row writes are closed after a conflicting or uncertain write",
  undeletable: "The preview registry lease could not be released",
} as const;

type Failure = keyof typeof failureMessages;

const failure = (reason: Failure) =>
  new StateStoreError({ message: failureMessages[reason] });

/** The fixed message of each failure the store's own errors can carry. */
export const previewRegistryStateFailures: Readonly<Record<Failure, string>> =
  failureMessages;

/** The bucket, stage folder and the two keys one PR's registry stage may hold. */
const registryStateScope = (prNumber: number) => {
  const { environment_id: stage } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const prefix = `${previewRegistryStack}/${stage}/`;
  return {
    bucket: previewEnvironmentState.bucket,
    prefix,
    rowKey: `${prefix}${previewRegistryLogicalId}.json`,
    leaseKey: `${prefix}__lease__.json`,
  };
};

type RegistryStateScope = ReturnType<typeof registryStateScope>;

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

const decodeRow = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.String,
      fqn: Schema.Literal(previewRegistryLogicalId),
      logicalId: Schema.Literal(previewRegistryLogicalId),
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
  readonly reason: Failure;
}

const objectBackend = (
  scope: RegistryStateScope,
  { accessToken, request }: Omit<PreviewRegistryStateOptions, "prNumber">
) => {
  const bucketPath = `b/${encodeURIComponent(scope.bucket)}/o`;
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

  const allowedKey = (key: string) =>
    key === scope.rowKey || key === scope.leaseKey;

  /** The stage's objects by name and generation, from one complete listing. */
  const listStage = Effect.gen(function* () {
    const query = new URLSearchParams({
      prefix: scope.prefix,
      maxResults: "10",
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

  const isLease = (text: string) => Option.isSome(decodeLease(text));
  const isRow = (text: string) => Option.isSome(decodeRow(text));

  const read = Effect.fn("PreviewRegistryState.read")(function* (key: string) {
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
    if (
      text === undefined ||
      !(key === scope.leaseKey ? isLease(text) : isRow(text))
    ) {
      return yield* failure("malformed");
    }
    return { text, version: generation };
  });

  let lease: { generation: string; expiresAt: number } | undefined;
  const writeLease = Effect.fn("PreviewRegistryState.writeLease")(function* (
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

  // The row's write cursor: unwritten until the first create succeeds, then
  // the generation of this store's last write, closed after any doubt.
  const row: {
    cursor:
      | "unwritten"
      | "closed"
      | { readonly generation: string; readonly status: string };
    writing: boolean;
  } = {
    cursor: "unwritten",
    writing: false,
  };

  const writeRow = (body: string, condition: WriteCondition | undefined) =>
    Effect.suspend(() => {
      const { cursor } = row;
      const decoded = decodeRow(body);
      if (cursor === "closed") return Effect.fail(failure("closed"));
      // Alchemy writes rows unconditionally; the store owns their
      // conditions. Two writes of the one row would race for one generation.
      if (
        row.writing ||
        condition !== undefined ||
        byteLength(body) > maxRowBytes ||
        Option.isNone(decoded)
      ) {
        row.cursor = "closed";
        return Effect.fail(failure(row.writing ? "closed" : "scope"));
      }
      row.writing = true;
      return upload(
        scope.rowKey,
        body,
        cursor === "unwritten" ? "0" : cursor.generation
      ).pipe(
        Effect.flatMap((result) =>
          "written" in result
            ? Effect.succeed(result.written)
            : Effect.fail(
                failure(result.status === 412 ? "conflict" : "unwritable")
              )
        ),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            row.writing = false;
            // A failure, an interruption or a concurrent write closes the row.
            row.cursor =
              Exit.isSuccess(exit) && row.cursor !== "closed"
                ? { generation: exit.value, status: decoded.value.status }
                : "closed";
          })
        )
      );
    });

  // Check the two generations together after the controller's last remote
  // checks. A previously valid controller lease cannot vouch for a GCS lease.
  const ownsPending = Effect.gen(function* () {
    const { cursor } = row;
    if (
      cursor === "unwritten" ||
      cursor === "closed" ||
      cursor.status !== "creating" ||
      !lease ||
      row.writing
    )
      return false;
    const current = yield* listStage;
    const now = yield* Clock.currentTimeMillis;
    return (
      !row.writing &&
      row.cursor === cursor &&
      current.get(scope.rowKey) === cursor.generation &&
      lease !== undefined &&
      current.get(scope.leaseKey) === lease.generation &&
      lease.expiresAt > now
    );
  });
  const confirmed = () => {
    const { cursor } = row;
    return !row.writing &&
      cursor !== "closed" &&
      cursor !== "unwritten" &&
      cursor.status === "created"
      ? cursor.generation
      : undefined;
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
      if (key === scope.rowKey) return writeRow(body, condition);
      return Effect.fail(failure("scope"));
    },
    delete: Effect.fn("PreviewRegistryState.deleteLease")(function* (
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
 * Alchemy's bucket state for one PR's registry stack, reached only through
 * `request`. Fails with a fixed `StateStoreError` for an invalid PR number,
 * a token that is not a redacted bearer token, or a missing transport,
 * before any request. The lease is bound to the ambient scope.
 */
export const makePreviewRegistryState = (
  options: PreviewRegistryStateOptions
): Effect.Effect<
  StateService & {
    readonly ownsPending: Effect.Effect<boolean, StateStoreError>;
    readonly confirmed: () => string | undefined;
  },
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> =>
  Effect.suspend(() => {
    const { prNumber, accessToken, request } = options;
    if (
      !Number.isSafeInteger(prNumber) ||
      prNumber <= 0 ||
      !Redacted.isRedacted(accessToken) ||
      !accessTokenPattern.test(String(Redacted.value(accessToken))) ||
      !(request instanceof Function)
    ) {
      return Effect.fail(failure("scope"));
    }
    return Effect.try({
      try: () => registryStateScope(prNumber),
      catch: () => failure("scope"),
    }).pipe(
      Effect.flatMap((scope) => {
        const { objects, ownsPending, confirmed } = objectBackend(scope, {
          accessToken,
          request,
        });
        return makeBucketState({
          id: "gcs-preview-registry",
          label: "Cloud Storage",
          objects: Effect.succeed(objects),
        }).pipe(
          Effect.map((service) => ({ ...service, ownsPending, confirmed }))
        );
      })
    );
  });
