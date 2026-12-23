import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { SingleInputActionFn } from "next-safe-action/hooks";

// The input an action is called with, as next-safe-action types it.
type ActionInput<Schema extends StandardSchemaV1 | undefined> = Parameters<
  SingleInputActionFn<unknown, Schema, unknown, unknown>
>[0];

/**
 * A change whose outcome couldn't be read back. `reason` is the read's own
 * localized error, such as an expired session.
 */
export type UnconfirmedChange = {
  readonly status: "unconfirmed";
  readonly reason?: string | undefined;
};

/**
 * Settles a change's unclear answer by what `readBack` finds. A server error,
 * a timeout and a lost request don't say whether the change was applied: a
 * later step, such as reading the saved state, may have failed after it. Data
 * and validation errors are the only clear answers and pass through. The
 * change is never submitted again, and one that can't be read back stays
 * `unconfirmed`.
 */
export const settleUnclearAction =
  <
    ServerError,
    Schema extends StandardSchemaV1 | undefined,
    ShapedErrors,
    Data,
    Settled,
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
    return {
      data: await readBack(input).catch(
        (): UnconfirmedChange => ({ status: "unconfirmed" })
      ),
    };
  };
