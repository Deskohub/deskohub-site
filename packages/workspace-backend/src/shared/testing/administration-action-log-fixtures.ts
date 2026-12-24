import { testEmailAddress } from "@deskohub/test-email";
import {
  type AdministrationOperationReference,
  CurrentAdministrationCaller,
} from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { CurrentAdministrationAction } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import { inArray } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { administrationActions } from "../../db/schema";
import {
  type AdministrationActionEnd,
  AdministrationActionLog,
} from "../../features/admin-cli/administration-action-log.service";
import { recordAdministrationAction } from "../../features/admin-cli/administration-action-record";

type ActionStart = Parameters<AdministrationActionLog["Service"]["start"]>[0];

/** An action an in-memory log holds, and how it ended. */
export interface RecordedAdministrationAction extends ActionStart {
  /** Undefined while the action runs. */
  readonly end: AdministrationActionEnd | undefined;
}

/** An action log in memory, which can refuse new actions. */
export const inMemoryAdministrationActionLog = () => {
  const actions: RecordedAdministrationAction[] = [];
  let refused = false;
  return {
    actions: (): readonly RecordedAdministrationAction[] => [...actions],
    refuse: (next: boolean) => {
      refused = next;
    },
    reset: () => {
      actions.length = 0;
      refused = false;
    },
    layer: Layer.succeed(AdministrationActionLog, {
      start: (action) =>
        refused
          ? Effect.fail(
              new EffectDrizzleQueryError({
                query: "insert into administration_actions",
                params: [],
                cause: new Error("The action log is unavailable."),
              })
            )
          : Effect.sync(() => {
              actions.push({ ...action, end: undefined });
              return String(actions.length - 1);
            }),
      finish: (id, end, namedRecordId) =>
        Effect.sync(() => {
          const started = actions[Number(id)];
          if (started === undefined) return;
          actions[Number(id)] = {
            ...started,
            end,
            changedRecordId: namedRecordId ?? started.changedRecordId,
          };
        }),
    }),
  };
};

/** How a record says its change ended, or undefined while it doesn't say. */
export type RecordedEnd = AdministrationActionEnd | undefined;

/**
 * Runs `change` as the recorded `operation` and adds to `ends` how its record
 * says it ended. The result is the change's own. An undefined end means that
 * the change reported no verdict although its operation needs one.
 */
export const recordingEnd = Effect.fnUntraced(function* <A, E, R>(
  operation: AdministrationOperationReference,
  change: Effect.Effect<A, E, R>,
  ends: RecordedEnd[]
) {
  const log = inMemoryAdministrationActionLog();
  return yield* recordAdministrationAction(
    { operation, changedRecordId: null },
    change,
    Effect.orDie
  ).pipe(
    Effect.provide(log.layer),
    Effect.provideService(CurrentAdministrationCaller, {
      actor: {
        accountId: customerAccountIdSchema.make("recorded-administrator"),
        email: testEmailAddress("recorded-administrator"),
      },
      channel: { _tag: "AdminUi" },
    }),
    Effect.onExit(() =>
      Effect.sync(() => {
        ends.push(log.actions()[0]?.end);
      })
    )
  );
});

/** {@link recordingEnd} for a test that needs only the recorded end. */
export const recordedEndOf = Effect.fnUntraced(function* <A, E, R>(
  operation: AdministrationOperationReference,
  change: Effect.Effect<A, E, R>
) {
  const ends: RecordedEnd[] = [];
  yield* Effect.exit(recordingEnd(operation, change, ends));
  return ends[0];
});

/**
 * Runs `change` as the recorded `operation` over the real action log, and
 * answers how the change exited and what its stored record says: its outcome,
 * with the failure a `failed` one names. The administrator needs a login.
 */
export const storedActionOf = Effect.fnUntraced(function* <A, E, R>(
  operation: AdministrationOperationReference,
  administrator: AdministratorAccountActor,
  change: Effect.Effect<A, E, R>
) {
  const { db } = yield* WorkspaceDatabase;
  const actionIds: string[] = [];
  const exit = yield* recordAdministrationAction(
    { operation, changedRecordId: null },
    Effect.flatMap(CurrentAdministrationAction, ({ id }) => {
      actionIds.push(id);
      return change;
    }),
    Effect.orDie
  ).pipe(
    Effect.provide(AdministrationActionLog.Default),
    Effect.provideService(CurrentAdministrationCaller, {
      actor: administrator,
      channel: { _tag: "AdminUi" },
    }),
    Effect.exit
  );
  const [row] = yield* db
    .select({
      outcome: administrationActions.outcome,
      failure: administrationActions.failure,
    })
    .from(administrationActions)
    .where(inArray(administrationActions.id, actionIds));
  return {
    exit,
    record: row?.failure ? `${row.outcome}: ${row.failure}` : row?.outcome,
  };
});
