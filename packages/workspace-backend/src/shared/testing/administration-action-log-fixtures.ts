import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer } from "effect";
import {
  type AdministrationActionEnd,
  AdministrationActionLog,
} from "../../features/admin-cli/administration-action-log.service";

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
