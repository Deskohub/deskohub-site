import { reservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import type { PassCheckoutRequests } from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import { readOwnedPassPurchaseOrderLocale } from "./backend/entry-pack-order";
import {
  displayPassPurchasePrice,
  readEntryPackCheckoutDraft,
  readEntryPackCheckoutPayment,
} from "./backend/entry-pack-purchase";
import {
  type PassPurchaseProduct,
  readPassCheckoutHandoffForPage,
} from "./backend/pass-checkout-handoff";
import { readPassPurchaseBuyer } from "./backend/pass-purchase-buyer";
import {
  loadUnlimitedCheckoutContinuation,
  readUnlimitedCheckoutRenewal,
} from "./backend/unlimited-pass-purchase";

type PassPageRequest = typeof PassCheckoutRequests.readPage.Type;

const orderId = (value: string) => orderIdSchema.make(value);

const encodeBilling = (
  billing: typeof reservationBillingSelectionSchema.Type
) =>
  Schema.encodeEffect(reservationBillingSelectionSchema)(billing).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject))
  );

/** Who is buying, with the sealed checkout link only that buyer can open. */
const readBuyer = Effect.fnUntraced(function* (
  product: PassPurchaseProduct["kind"],
  handoffToken: string | undefined
) {
  const buyer = yield* readPassPurchaseBuyer();
  if (handoffToken === undefined || buyer.kind === "signed-out") {
    return { buyer };
  }
  const handoff = yield* readPassCheckoutHandoffForPage(handoffToken, product);
  if (!handoff) return { buyer };
  // The buyer's account and referral stay sealed in the token.
  const { holderEmail, predecessorOrderIds, statusPath } = handoff;
  return {
    buyer,
    handoff: {
      orderId: handoff.orderId,
      product: handoff.product,
      ...(holderEmail && { holderEmail }),
      ...(predecessorOrderIds && { predecessorOrderIds }),
      ...(statusPath && { statusPath }),
    },
  };
});

const readEntryPackPayment = Effect.fnUntraced(function* (id: OrderId) {
  const payment = yield* readEntryPackCheckoutPayment(id);
  if (payment.kind === "status") return payment;
  const details = {
    locale: payment.locale,
    product: payment.product,
    billing: yield* encodeBilling(payment.billing),
    price: displayPassPurchasePrice(payment.quote),
    validFrom: payment.validFrom,
    validUntil: payment.validUntil,
    ...(payment.holderEmail && { holderEmail: payment.holderEmail }),
  };
  return payment.kind === "retry"
    ? {
        kind: payment.kind,
        ...details,
        priorPaymentAttemptId: payment.priorPaymentAttemptId,
      }
    : { kind: payment.kind, ...details };
});

const readEntryPackDraft = Effect.fnUntraced(function* (id: OrderId) {
  const draft = yield* readEntryPackCheckoutDraft(id);
  if (draft.kind !== "draft") return draft;
  const { holderEmail, ...details } = draft;
  return { ...details, ...(holderEmail && { holderEmail }) };
});

const readEntryPackPage = Effect.fnUntraced(function* ({
  order,
  handoffToken,
}: Extract<PassPageRequest, { readonly kind: "entry-pack" }>) {
  const page = yield* readBuyer("entry-pack", handoffToken);
  const { kind } = page.buyer;
  if (!order || (kind !== "linked" && kind !== "profile-required")) {
    return { kind: "entry-pack" as const, ...page };
  }
  const id = orderId(order.orderId);
  const draft = yield* Effect.gen(function* () {
    if (order.step === "pay") return yield* readEntryPackPayment(id);
    return yield* readEntryPackDraft(id);
  }).pipe(
    Effect.catchTag("EntryPackPurchaseError", () =>
      Effect.succeed({ kind: "missing" as const })
    )
  );
  return { kind: "entry-pack" as const, ...page, draft };
});

const readContinuation = Effect.fnUntraced(function* (
  id: OrderId,
  mode: Parameters<typeof loadUnlimitedCheckoutContinuation>[1]
) {
  const kind = "unlimited-continuation" as const;
  const continuation = yield* loadUnlimitedCheckoutContinuation(id, mode);
  if (!continuation) return { kind };
  if (continuation.kind === "status") return { kind, continuation };
  const details = {
    locale: continuation.locale,
    selection: continuation.selection,
    renewsPassId: continuation.renewsPassId,
    ...(continuation.holderEmail && { holderEmail: continuation.holderEmail }),
    ...(continuation.autoRenew && { autoRenew: continuation.autoRenew }),
  };
  if (continuation.kind === "details") {
    return { kind, continuation: { kind: continuation.kind, ...details } };
  }
  const { billing, ...payment } = continuation.payment;
  return {
    kind,
    continuation: {
      kind: continuation.kind,
      ...details,
      payment: { ...payment, billing: yield* encodeBilling(billing) },
    },
  };
});

const readRenewal = Effect.fnUntraced(function* (
  passId: OrderId,
  resumePending: boolean
) {
  const kind = "unlimited-renewal" as const;
  const renewal = yield* readUnlimitedCheckoutRenewal(passId, resumePending);
  if (!renewal) return { kind };
  if (renewal.kind === "in-progress") return { kind, renewal };
  const { pendingOrderId, selection } = renewal;
  return {
    kind,
    renewal: {
      kind: renewal.kind,
      selection,
      ...(pendingOrderId && { pendingOrderId }),
    },
  };
});

/**
 * What a pass purchase page shows the caller, from the same reads the page
 * runs on its own deployment. The session names the buyer, never the request.
 */
export const readPassPage = Effect.fn("passes.readPage")(function* (
  request: PassPageRequest
) {
  switch (request.kind) {
    case "order-locale": {
      const locale = yield* readOwnedPassPurchaseOrderLocale(
        orderId(request.orderId),
        request.product
      );
      return { kind: request.kind, ...(locale && { locale }) };
    }
    case "entry-pack":
      return yield* readEntryPackPage(request);
    case "unlimited":
      return {
        kind: request.kind,
        ...(yield* readBuyer("unlimited", request.handoffToken)),
      };
    case "unlimited-continuation":
      return yield* readContinuation(orderId(request.orderId), request.mode);
    case "unlimited-renewal":
      return yield* readRenewal(orderId(request.passId), request.resumePending);
  }
});
