import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  passCheckoutHandoffTokenMaxLength,
  unlimitedCheckoutPredecessorLimit,
} from "@deskohub/workspace-domain/features/passes/pass-checkout";
import { entryPackProductSchema } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { unlimitedPassSelectionSchema } from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import { reservationContactEmailSchema } from "@deskohub/workspace-domain/features/reservation/reservation-contact";
import { Effect, Schema } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import { makeSealedState } from "../../../shared/sealed-state";
import { isRejectedToken } from "../../../shared/sealed-state-error";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { canonicalPromotionCodeSchema } from "../../discounts/contracts";
import { readOwnedPassPurchaseStatusPath } from "./entry-pack-order";

const productSchema = Schema.Union([
  entryPackProductSchema,
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    selection: unlimitedPassSelectionSchema,
  }),
]);

export type PassPurchaseProduct = typeof productSchema.Type;

const checkoutHandoff = makeSealedState({
  purpose: "pass-checkout-details",
  ttlMilliseconds: 30 * 60 * 1000,
  maxTokenLength: passCheckoutHandoffTokenMaxLength,
  schema: Schema.Struct({
    buyerAccountId: customerAccountIdSchema,
    orderId: orderIdSchema,
    product: productSchema,
    holderEmail: Schema.optionalKey(reservationContactEmailSchema),
    referralCode: Schema.optionalKey(canonicalPromotionCodeSchema),
    predecessorOrderIds: Schema.optionalKey(
      Schema.Array(orderIdSchema).check(
        Schema.isMaxLength(unlimitedCheckoutPredecessorLimit)
      )
    ),
  }),
});

export const sealPassCheckoutHandoff = checkoutHandoff.seal;
export type PassCheckoutHandoff = Parameters<typeof sealPassCheckoutHandoff>[0];

export const matchesPassCheckoutHandoff = (
  handoff: PassCheckoutHandoff,
  input: {
    readonly orderId: typeof orderIdSchema.Type;
    readonly holderEmail?: string;
  }
) =>
  handoff.orderId.toLowerCase() === input.orderId.toLowerCase() &&
  handoff.holderEmail === input.holderEmail?.toLowerCase();

export const readPassCheckoutHandoff = Effect.fn("passes.readCheckoutHandoff")(
  function* (token: string) {
    const actor = yield* CurrentCustomerAccount;
    const { accountId } = yield* actor.requireActive;
    const handoff = yield* checkoutHandoff.open(token).pipe(
      Effect.tapError((failure) =>
        isRejectedToken(failure)
          ? Effect.void
          : logUnavailableFailure("handoff-unreadable", failure)
      ),
      Effect.orElseSucceed(() => undefined)
    );
    if (handoff?.buyerAccountId !== accountId) return undefined;
    return handoff;
  }
);

export const readPassCheckoutHandoffForPage = Effect.fn(
  "passes.readCheckoutHandoffForPage"
)(function* (token: string, productKind: PassPurchaseProduct["kind"]) {
  const handoff = yield* readPassCheckoutHandoff(token);
  if (handoff?.product.kind !== productKind) return undefined;
  const statusPath = yield* readOwnedPassPurchaseStatusPath(
    handoff.orderId,
    handoff.buyerAccountId,
    productKind
  );
  return { ...handoff, statusPath };
});
