// Update exactly one Cloud Run service of a PR's fully drained, API-closed
// preview environment stack, and nothing else.
//
// The stage lives in the shared preview state bucket at
// `${previewEnvironmentState.stack}/${environmentId}/` and may hold only the
// receipt's rows and the stage's deploy lease. The receipt names exactly the
// draining foundation, the three services and the two worker invocation
// grants, each at its verified generation. The shared stage adapter in
// `preview-stage-objects.ts` confines every request. This store allows only
// the two row writes Alchemy's Apply makes for one ordinary service update:
//
// 1. The `updating` marker, at the changed row's receipt generation: the
//    receipt row with the new props, its own attr, identity, downstream,
//    bindings, removal policy and provider fields, and the receipt row as
//    `old`.
// 2. Only after `confirmChange(attr)`, the `updated` row at the marker's
//    generation: the receipt row with the new props and exactly that attr.
//
// Each transition runs under the store's exclusion and the lease permit,
// and needs every row read, a fresh complete listing that shows every row
// where this store left it, and this store's own unexpired lease. Every
// other row stays at its receipt generation. Stack outputs, other keys, row
// deletes and stage-wide deletes are refused. Any listing that shows a row
// this store does not account for, any read of an unexpected value, and any
// row write outside these steps, or that fails or ends without a clear
// answer, closes every row write and confirmation for the store's lifetime.
// Lease reads skip the row checks, so Alchemy can still release this
// store's own lease after a conflict. Nothing is retried or resumed here.
// Errors carry fixed messages only.

import { isDeepStrictEqual } from "node:util";
import type { Service } from "@alchemy.run/gcp/Run/Service";
import {
  previewClosedServiceLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewFoundationLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type BucketObjects,
  makeBucketState,
  type WriteCondition,
} from "alchemy/State/BucketState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import { encodeState } from "alchemy/State/StateEncoding";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import {
  byteLength,
  decodeLease,
  decodeRowObject,
  isStageAccess,
  makeStageObjects,
  maxRowBytes,
  type RowObject,
  receiptGenerations,
  rowDecoder,
  type StageAccess,
  type StageFailure,
  type StageKeys,
  stageKeys,
} from "./preview-stage-objects";

/** One service's resolved props, as the per-PR stack declares them. */
export type PreviewServiceProps = ReturnType<
  typeof previewEnvironmentServiceProps
>;

/** What the Cloud Run provider confirms after it applied the update. */
export type PreviewServiceAttributes = Service["Attributes"];

export interface PreviewServiceChangeStateOptions extends StageAccess {
  /**
   * The exact set of surviving logical IDs, each at the verified
   * generation from the controller.
   */
  readonly generations: Readonly<Record<string, string>>;
  /** The one service this deploy updates. */
  readonly role: PreviewRole;
  /** The service's props its receipt row holds. */
  readonly previousProps: PreviewServiceProps;
  /** The props the update applies. */
  readonly nextProps: PreviewServiceProps;
}

export interface PreviewServiceChangeChecks {
  /**
   * Whether the service row stands `updating` at the generation this store
   * wrote, every other row was read at its receipt generation, no write is
   * in flight, and a fresh listing shows exactly those generations and this
   * store's live lease. False before the marker and after the final write.
   */
  readonly ownsChange: () => Effect.Effect<boolean, StateStoreError>;
  /**
   * Checks the same as `ownsChange()`, which must have held just before,
   * and, when it holds, pins `attr` as the only value the final `updated`
   * row may carry. Call it once, only with the attr the provider confirmed.
   */
  readonly confirmChange: (
    attr: PreviewServiceAttributes
  ) => Effect.Effect<boolean, StateStoreError>;
  /**
   * Each row's generation, once the service row was written `updated` with
   * the confirmed attr and every other row was read at its receipt
   * generation, with nothing failed.
   */
  readonly confirmed: () => Readonly<Record<string, string>> | undefined;
}

const failureMessages = {
  scope:
    "The preview service change state store refused an operation outside its PR's environment stage",
  unreadable: "The preview service change state could not be read",
  foreign:
    "The preview environment stage holds an object the service change does not own",
  malformed: "The preview service change state holds an unexpected object",
  changing: "The preview service change state changed outside this deploy",
  unwritable: "The preview service change state could not be written",
  conflict: "The preview service row changed outside this deploy",
  closed:
    "Preview service row changes are closed after a conflicting or uncertain change",
  undeletable: "The preview service change state could not delete an object",
} as const satisfies Record<StageFailure, string>;

/** The fixed message of each failure the store's own errors can carry. */
export const previewServiceChangeStateFailures: Readonly<
  Record<StageFailure, string>
> = failureMessages;

const userAgent = "Deskohub-Workspace-Preview-Service-Change-State";

/** Every row of the drained, API-closed stack. */
const logicalIds = [
  ...previewFoundationLogicalIds,
  ...previewClosedServiceLogicalIds,
];

const serviceIds = new Set<string>(Object.values(previewServiceLogicalIds));

const decodeServiceStatus = Schema.decodeUnknownOption(
  Schema.Literals(["created", "updated"])
);
const decodeCreated = Schema.decodeUnknownOption(Schema.Literal("created"));

/** `value` as Alchemy's bucket state persists it, if a JSON object. */
const persisted = (
  value: PreviewServiceProps | PreviewServiceAttributes
): RowObject | undefined => {
  try {
    return Option.getOrUndefined(
      decodeRowObject(JSON.stringify(encodeState(value)))
    );
  } catch {
    return;
  }
};

const decodeRevision = (serviceId: string, location: string) =>
  Schema.decodeUnknownOption(
    Schema.Struct({
      serviceId: Schema.Literal(serviceId),
      location: Schema.Literal(location),
      template: Schema.Struct({ revision: Schema.String }),
      traffic: Schema.Tuple([
        Schema.Struct({ revision: Schema.String, tag: Schema.NonEmptyString }),
      ]),
    })
  );

/**
 * Both props snapshots, for the PR's own service of `role` in its region,
 * each serving its own tagged revision, with a new revision tag.
 */
const serviceChangeOf = (
  prNumber: number,
  role: PreviewRole,
  previousProps: PreviewServiceProps,
  nextProps: PreviewServiceProps
) => {
  if (!Object.hasOwn(previewServiceLogicalIds, role)) return;
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const serviceId: string = resources.services[role];
  const decode = decodeRevision(serviceId, resources.region);
  const previous = persisted(previousProps);
  const next = persisted(nextProps);
  if (!previous || !next || isDeepStrictEqual(previous, next)) return;
  const tagOf = (props: RowObject) => {
    const decoded = decode(props);
    if (Option.isNone(decoded)) return undefined;
    const { template, traffic } = decoded.value;
    const [target] = traffic;
    const revision = `${serviceId}-${target.tag}`;
    return template.revision === revision && target.revision === revision
      ? target.tag
      : undefined;
  };
  const before = tagOf(previous);
  const after = tagOf(next);
  if (before === undefined || after === undefined || before === after) return;
  return { logicalId: previewServiceLogicalIds[role], previous, next };
};

type ServiceChange = NonNullable<ReturnType<typeof serviceChangeOf>>;

/** Where the service row stands: its receipt, the marker, or the update. */
type Phase = "receipt" | "updating" | "updated";

interface Row {
  readonly logicalId: string;
  readonly receipt: string;
  /** The row as read at its receipt generation. */
  baseline: RowObject | undefined;
  /** The value of this store's last write. */
  written: RowObject | undefined;
  generation: string;
}

const objectBackend = (
  scope: StageKeys,
  { accessToken, request }: Omit<StageAccess, "prNumber">,
  receipt: ReadonlyMap<string, string>,
  change: ServiceChange
) => {
  const stage = makeStageObjects({
    failures: failureMessages,
    userAgent,
    keys: scope,
    accessToken,
    request,
  });
  const { failure, leaseAccess } = stage;

  const rows = new Map<string, Row>(
    [...scope.rowKeys].map(([logicalId, key]): [string, Row] => {
      const generation = receipt.get(logicalId) ?? "";
      return [
        key,
        {
          logicalId,
          receipt: generation,
          baseline: undefined,
          written: undefined,
          generation,
        },
      ];
    })
  );
  const decoders = new Map(
    [...rows].map(([key, row]) => [key, rowDecoder(row.logicalId)])
  );
  const serviceKey = scope.rowKeys.get(change.logicalId) ?? "";
  const service = rows.get(serviceKey);
  if (!service) throw new Error("missing service row");

  let phase: Phase = "receipt";
  // A write of the service row is in flight.
  let busy = false;
  // Any doubt about any row closes every row write and confirmation.
  let closed = false;
  // The last ownership check held.
  let proven = false;
  // The confirmed attr, as the final row must carry it.
  let pinned: RowObject | undefined;

  const close = (reason: StageFailure) => {
    closed = true;
    return Effect.fail(failure(reason));
  };

  /** Closes on any failure of `effect`, even interruption. */
  const closing = <A>(effect: Effect.Effect<A, StateStoreError>) =>
    effect.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) closed = true;
        })
      )
    );

  // A listing can race the service write, including one that completes
  // between dispatch and receipt. No in-flight allowance extends to the
  // ownership checks: their listing runs under the exclusion.
  const accountedFor = (
    before: { generation: string; busy: boolean },
    objects: ReadonlyMap<string, string>
  ) => {
    for (const [key, row] of rows) {
      const listed = objects.get(key);
      if (row === service) {
        if (busy || before.busy) continue;
        if (listed !== before.generation && listed !== row.generation)
          return false;
      } else if (listed !== row.generation) {
        return false;
      }
    }
    return true;
  };

  /** One complete listing, which must show the stage as this store left it. */
  const listStage = closing(
    Effect.gen(function* () {
      const before = { generation: service.generation, busy };
      const objects = yield* stage.list;
      if (!accountedFor(before, objects)) return yield* close("changing");
      return objects;
    })
  );

  const checkedObject = (key: string, text: string) => {
    const decode = decoders.get(key);
    if (!decode || Option.isNone(decode(text))) return;
    return Option.getOrUndefined(decodeRowObject(text));
  };

  /** A settled receipt row: no interrupted change, the expected status. */
  const settled = (row: Row, value: RowObject) => {
    const status = serviceIds.has(row.logicalId)
      ? decodeServiceStatus(value.status)
      : decodeCreated(value.status);
    if (
      Option.isNone(status) ||
      Object.hasOwn(value, "old") ||
      (row === service && !isDeepStrictEqual(value.props, change.previous))
    ) {
      return false;
    }
    if (row.baseline === undefined) row.baseline = value;
    return isDeepStrictEqual(row.baseline, value);
  };

  /** A row's value at this generation is its receipt or this store's write. */
  const checkRow = (
    key: string,
    row: Row,
    generation: string,
    text: string | undefined
  ) => {
    if (text === undefined) return close("malformed");
    const value = checkedObject(key, text);
    if (!value) return close("malformed");
    if (generation === row.receipt) {
      return settled(row, value) ? Effect.succeed(text) : close("malformed");
    }
    return generation === row.generation &&
      isDeepStrictEqual(row.written, value)
      ? Effect.succeed(text)
      : close("changing");
  };

  /** The lease, from a listing that ignores rows, so cleanup still works. */
  const readLease = Effect.gen(function* () {
    const generation = (yield* stage.list).get(scope.leaseKey);
    if (generation === undefined) return undefined;
    const text = yield* stage.readAt(scope.leaseKey, generation);
    if (text === undefined || Option.isNone(decodeLease(text))) {
      return yield* failure("malformed");
    }
    return { text, version: generation };
  });

  const read = (key: string) => {
    if (key === scope.leaseKey) return readLease;
    const row = rows.get(key);
    if (!row) return close("scope");
    return closing(
      Effect.gen(function* () {
        const generation = (yield* listStage).get(key);
        if (generation === undefined) return undefined;
        const text = yield* stage.readAt(key, generation);
        return {
          text: yield* checkRow(key, row, generation, text),
          version: generation,
        };
      })
    );
  };

  const allRead = () =>
    [...rows.values()].every((row) => row.baseline !== undefined);

  const generationsMatch = (current: ReadonlyMap<string, string>) =>
    [...rows].every(([key, row]) => current.get(key) === row.generation);

  // Transitions and ownership checks exclude each other, and hold the lease
  // permit so a renewal cannot land between a check and its use.
  const exclusion = Semaphore.makeUnsafe(1);
  const exclusive = <A>(effect: Effect.Effect<A, StateStoreError>) =>
    effect.pipe(leaseAccess.withPermit, exclusion.withPermit);

  /** A fresh listing shows every row where this store left it and its lease. */
  const owned = Effect.gen(function* () {
    const listing = yield* listStage;
    const now = yield* Clock.currentTimeMillis;
    return stage.holdsLease(listing, now) && generationsMatch(listing);
  });

  /** The only value the service row may take next, if any. */
  const nextValue = (): RowObject | undefined => {
    const { baseline } = service;
    if (baseline === undefined || !allRead()) return;
    if (phase === "receipt") {
      return {
        ...baseline,
        status: "updating",
        props: change.next,
        old: baseline,
      };
    }
    if (phase === "updating" && pinned !== undefined) {
      return {
        ...baseline,
        status: "updated",
        props: change.next,
        attr: pinned,
      };
    }
  };

  const writeService = (body: string, condition: WriteCondition | undefined) =>
    Effect.suspend(() => {
      if (closed) return Effect.fail(failure("closed"));
      // Alchemy writes rows unconditionally; the store owns the condition.
      if (busy) return close("closed");
      if (condition !== undefined || byteLength(body) > maxRowBytes)
        return close("scope");
      const value = checkedObject(serviceKey, body);
      const expected = nextValue();
      if (!value || !expected || !isDeepStrictEqual(value, expected))
        return close("scope");
      const to: Phase = phase === "receipt" ? "updating" : "updated";
      busy = true;
      proven = false;
      return closing(
        exclusive(
          Effect.gen(function* () {
            if (closed) return yield* failure("closed");
            if (!(yield* owned)) return yield* close("changing");
            const result = yield* stage.upload(
              serviceKey,
              body,
              service.generation
            );
            if (!("written" in result)) {
              return yield* close(
                result.status === 412 ? "conflict" : "unwritable"
              );
            }
            service.generation = result.written;
            service.written = value;
            phase = to;
            return result.written;
          })
        )
      ).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            busy = false;
          })
        )
      );
    });

  /** The marker stands, every row was read and nothing is in flight. */
  const markerStands = () =>
    !closed && phase === "updating" && !busy && allRead();

  /** Checks ownership under the exclusion; `pin` runs there when it holds. */
  const checkOwnership = (pin?: RowObject) =>
    exclusive(
      Effect.gen(function* () {
        // A renewal temporarily clears the generation until its upload settles.
        if (!markerStands() || !stage.hasLease()) return false;
        const holds = (yield* owned) && markerStands();
        proven = holds && pin === undefined;
        if (holds && pin !== undefined) pinned = pin;
        return holds;
      })
    );

  const ownsChange = () =>
    Effect.suspend(() => {
      proven = false;
      return markerStands() ? checkOwnership() : Effect.succeed(false);
    });

  const confirmChange = (attr: PreviewServiceAttributes) =>
    Effect.suspend(() => {
      if (closed) return Effect.succeed(false);
      // One attr, once: a second confirmation is not this deploy's.
      if (pinned !== undefined) return close("scope");
      const snapshot = persisted(attr);
      if (snapshot === undefined) return close("scope");
      if (!proven || !markerStands()) return Effect.succeed(false);
      proven = false;
      return checkOwnership(snapshot);
    });

  const confirmed = () => {
    if (
      closed ||
      busy ||
      phase !== "updated" ||
      pinned === undefined ||
      !allRead()
    ) {
      return undefined;
    }
    return Object.freeze(
      Object.fromEntries(
        [...rows.values()].map((row) => [row.logicalId, row.generation])
      )
    );
  };

  const objects: BucketObjects = {
    listKeys: (prefix) =>
      prefix === scope.prefix
        ? listStage.pipe(Effect.map((objects) => [...objects.keys()]))
        : close("scope"),
    listChildren: () => close("scope"),
    read,
    write: (key, body, condition) => {
      if (key === scope.leaseKey) return stage.writeLease(body, condition);
      if (key === serviceKey) return writeService(body, condition);
      // Every other row stays, and nothing else belongs in the stage.
      return close("scope");
    },
    delete: (key, ifVersion) =>
      key === scope.leaseKey ? stage.deleteLease(ifVersion) : close("scope"),
    deleteMany: () => close("scope"),
  };
  return { objects, ownsChange, confirmChange, confirmed };
};

/**
 * Alchemy's bucket state for updating one service of a PR's drained,
 * API-closed environment stage from `previousProps` to `nextProps`. Fails
 * with a fixed `StateStoreError` before any request for an invalid PR
 * number, a token that is not a redacted bearer token, a missing
 * transport, an unknown role, props that are not the PR's own service of
 * that role in its region on a new revision tag, or generations that are
 * not exactly the stage's logical IDs at canonical generations. Snapshots
 * every input. The lease is bound to the ambient scope.
 */
export const makePreviewServiceChangeState = (
  options: PreviewServiceChangeStateOptions
): Effect.Effect<
  StateService & PreviewServiceChangeChecks,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> =>
  Effect.suspend(() => {
    const scopeFailure = new StateStoreError({
      message: failureMessages.scope,
    });
    if (!isStageAccess(options)) return Effect.fail(scopeFailure);
    const { prNumber, accessToken, request, generations, role } = options;
    const change = serviceChangeOf(
      prNumber,
      role,
      options.previousProps,
      options.nextProps
    );
    if (change === undefined) return Effect.fail(scopeFailure);
    const receipt = receiptGenerations(logicalIds, generations);
    if (receipt === undefined) return Effect.fail(scopeFailure);
    return Effect.try({
      try: () => stageKeys(previewEnvironmentState.stack, logicalIds, prNumber),
      catch: () => scopeFailure,
    }).pipe(
      Effect.flatMap((scope) => {
        const { objects, ownsChange, confirmChange, confirmed } = objectBackend(
          scope,
          { accessToken, request },
          receipt,
          change
        );
        return makeBucketState({
          id: "gcs-preview-service-change",
          label: "Cloud Storage",
          objects: Effect.succeed(objects),
        }).pipe(
          Effect.map((service) => ({
            ...service,
            ownsChange,
            confirmChange,
            confirmed,
          }))
        );
      })
    );
  });
