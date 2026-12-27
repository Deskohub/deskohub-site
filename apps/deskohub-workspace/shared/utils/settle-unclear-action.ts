import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { SingleInputActionFn } from "next-safe-action/hooks";

// The input an action is called with, as next-safe-action types it.
type ActionInput<Schema extends StandardSchemaV1 | undefined> = Parameters<
  SingleInputActionFn<unknown, Schema, unknown, unknown>
>[0];

/**
 * A change whose outcome couldn't be read back. `reason` says why, in the
 * servers' localized words, such as an expired session.
 */
export type UnconfirmedChange = {
  readonly status: "unconfirmed";
  readonly reason?: string | undefined;
};

const isUnconfirmed = (settled: {
  readonly status: string;
}): settled is UnconfirmedChange => settled.status === "unconfirmed";

/**
 * Settles a change's unclear answer by what `readBack` finds. A server error,
 * a timeout and a lost request don't say whether the change was applied: a
 * later step, such as reading the saved state, may have failed after it. Data
 * and validation errors are the only clear answers and pass through. The
 * change is never submitted again, and one that can't be read back stays
 * `unconfirmed`, with the change's own server error and the read's as its
 * reason: only one of them may say that the customer has to sign in again.
 */
export const settleUnclearAction =
  <
    ServerError extends string,
    Schema extends StandardSchemaV1 | undefined,
    ShapedErrors,
    Data,
    Settled extends { readonly status: string },
  >(
    change: SingleInputActionFn<ServerError, Schema, ShapedErrors, Data>,
    readBack: (
      input: ActionInput<Schema>
    ) => Promise<Settled | UnconfirmedChange>
  ): SingleInputActionFn<
    ServerError,
    Schema,
    ShapedErrors,
    Data | Settled | UnconfirmedChange
  > =>
  async (input) => {
    const answer = await change(input).catch(() => undefined);
    if (answer?.data !== undefined || answer?.validationErrors !== undefined) {
      return answer;
    }
    const settled = await readBack(input).catch(
      (): UnconfirmedChange => ({ status: "unconfirmed" })
    );
    if (!isUnconfirmed(settled)) return { data: settled };
    const reasons = new Set(
      [answer?.serverError, settled.reason].filter(Boolean)
    );
    return {
      data: {
        status: "unconfirmed",
        reason: [...reasons].join(" ") || undefined,
      },
    };
  };
