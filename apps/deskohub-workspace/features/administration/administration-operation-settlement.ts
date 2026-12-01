import "server-only";

import type {
  OperationDecodedInput,
  Operations,
} from "@deskohub/workspace-admin-api";
import { Data, Effect } from "effect";
import { revalidateLocalizedPath } from "@/features/i18n/server/revalidate-localized-path";
import type { AdministrationPath } from "./administration-href";

/**
 * What a successful operation made stale. The operation group declares it;
 * each adapter applies it once the result is known.
 */
export type OperationSettlement<Input> = {
  /**
   * Starts refreshing caches the change made stale. It throws when Next.js
   * refuses, so call it from the request's own async context: the Admin UI
   * runs it after its action settles, and the administration API starts it
   * best effort with {@link startOperationSettlement}.
   */
  readonly refreshes?: (input: Input) => void;
  /**
   * The administration pages the change made stale. Every adapter
   * revalidates them in each locale: the Admin UI after its action settles,
   * the administration API best effort with {@link startOperationSettlement}.
   */
  readonly revalidates?: (input: Input) => readonly AdministrationPath[];
};

export type OperationSettlements<Ops extends Operations> = {
  readonly [Name in keyof Ops]?: OperationSettlement<
    OperationDecodedInput<Ops[Name]>
  >;
};

class OperationSettlementError extends Data.TaggedError(
  "OperationSettlementError"
)<{
  readonly cause: unknown;
}> {}

/** Runs one settlement step; a step Next.js refuses is logged and skipped. */
const settleBestEffort = (settle: () => void, refusal: string) =>
  Effect.try({
    try: settle,
    catch: (cause) => new OperationSettlementError({ cause }),
  }).pipe(
    Effect.tapError(({ cause }) => Effect.logWarning(refusal, { cause })),
    Effect.ignore
  );

/**
 * Applies a settlement from inside a fiber, for the administration API: starts
 * its refresh and revalidates its pages in each locale. Both are best effort
 * and independent: a step that Next.js refuses is logged and skipped, and
 * never changes the operation's result.
 */
export const startOperationSettlement = <Input>(
  settlement: OperationSettlement<Input>,
  input: Input
) =>
  Effect.andThen(
    settleBestEffort(
      () => settlement.refreshes?.(input),
      "Administration cache refresh could not start"
    ),
    settleBestEffort(() => {
      for (const path of settlement.revalidates?.(input) ?? []) {
        revalidateLocalizedPath(path);
      }
    }, "Administration page revalidation failed")
  );
