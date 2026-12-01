import { discountOperations } from "@deskohub/workspace-admin-api";
import {
  type DiscountAdminMutation,
  discountAdminMutationSchema,
} from "@deskohub/workspace-domain/features/discounts/admin/contracts";
import { Context, Effect, Layer } from "effect";
import {
  type AdministrationOperationPort,
  makeAdministrationOperationPort,
  type OperationHandlers,
  type OperationLedger,
  unscopedOperationLedger,
} from "../../administration/operation-port";
import {
  DiscountAdministration,
  type DiscountTargetScope,
} from "./discount-administration.service";
import {
  type DiscountMutationFailure,
  toDiscountOperationError,
} from "./discount-operation-errors";
import { executeDiscountAdminMutation } from "./execute-discount-admin-mutation";

const workspaceDiscountOperations = {
  mutateDiscounts: {
    ...discountOperations.mutateDiscounts,
    input: discountAdminMutationSchema,
  },
};
export type DiscountOperationRegistry = typeof workspaceDiscountOperations;

/**
 * Where a discount mutation records its request ID. The administration API
 * keeps one per caller's channel; the Admin UI applies directly because
 * server actions aren't retried automatically.
 */
export class DiscountRequestLedger extends Context.Service<
  DiscountRequestLedger,
  OperationLedger<DiscountOperationRegistry>
>()("@deskohub-workspace/discounts/DiscountRequestLedger") {
  /** Applies every request; the caller never retries one on its own. */
  static unscoped = Layer.succeed(
    this,
    unscopedOperationLedger<DiscountOperationRegistry>()
  );
}

/**
 * Starts refreshing what a successful discount mutation made stale: the
 * calendar's discount source and the customer pages it changed. Best effort:
 * it never fails and never changes the mutation's result. The hosting runtime
 * supplies it, since each runtime invalidates its own caches.
 */
export class DiscountMutationSettlement extends Context.Service<
  DiscountMutationSettlement,
  {
    readonly start: (mutation: DiscountAdminMutation) => Effect.Effect<void>;
  }
>()("@deskohub-workspace/discounts/DiscountMutationSettlement") {
  /** Settles nothing, for a runtime that holds no cache the mutation stales. */
  static None = Layer.succeed(this, { start: () => Effect.void });
}

/**
 * Builds the discount operation port from the discount administration, for
 * an adapter that holds the service itself.
 */
export const makeDiscountOperations = Effect.fnUntraced(function* (
  targetScope: DiscountTargetScope
) {
  const administration = yield* DiscountAdministration;
  const handlers: OperationHandlers<
    DiscountOperationRegistry,
    DiscountMutationFailure,
    never
  > = {
    mutateDiscounts: (mutation) =>
      executeDiscountAdminMutation(mutation, targetScope).pipe(
        Effect.provideService(DiscountAdministration, administration)
      ),
  };
  return yield* makeAdministrationOperationPort({
    group: "DiscountOperations",
    operations: workspaceDiscountOperations,
    handlers,
    ledger: DiscountRequestLedger,
    toOperationError: toDiscountOperationError,
  });
});

/** The discount operation port the Admin UI and `/api/v1/cli` call. */
export class DiscountOperations extends Context.Service<
  DiscountOperations,
  AdministrationOperationPort<DiscountOperationRegistry, DiscountRequestLedger>
>()("@deskohub-workspace/discounts/DiscountOperations") {
  static Default = Layer.effect(this, makeDiscountOperations("all"));
}
