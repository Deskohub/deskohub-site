import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  OrderId,
  OrderKind,
} from "@deskohub/workspace-domain/features/order/order";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect } from "effect";
import type { PassPurchaseAccountingSnapshot } from "../../../accounting/accounting-document-snapshot-schema";
import type { DiscountCommitment } from "../../../discounts/commitment";
import type {
  PaymentLifecycleRepository,
  PaymentLifecycleRepositoryError,
} from "../repositories/payment-lifecycle.repository";
import type {
  AdmittingOrderPaymentHandler,
  OrderPaymentHandler,
} from "./order-payment-handler";

export type ReservationPaymentAdmissionDetails = Pick<
  Parameters<
    PaymentLifecycleRepository["Service"]["completeInternalPayment"]
  >[0],
  "commitment" | "accountingSnapshot"
>;

export type EntryPackPaymentAdmissionDetails = {
  readonly approvedAfterAttemptId: PaymentAttemptId | null;
  readonly recordConsent: Effect.Effect<void, PaymentLifecycleRepositoryError>;
  readonly commitment: DiscountCommitment;
  readonly snapshot: PassPurchaseAccountingSnapshot;
};

interface PaymentAdmissionDetails {
  readonly reservation: ReservationPaymentAdmissionDetails;
  readonly "pass-purchase": EntryPackPaymentAdmissionDetails;
}

export type PaymentAdmissionDetailsFor<Kind extends OrderKind> =
  PaymentAdmissionDetails[Kind];

export type HandlersByKind = {
  readonly [Kind in OrderKind]?: AdmittingOrderPaymentHandler<
    PaymentAdmissionDetailsFor<Kind>
  >;
};

interface IOrderPaymentHandlers {
  readonly byKind: HandlersByKind;
  readonly forOrder: (
    orderId: OrderId
  ) => Effect.Effect<OrderPaymentHandler | undefined, EffectDrizzleQueryError>;
}

export class OrderPaymentHandlers extends Context.Service<
  OrderPaymentHandlers,
  IOrderPaymentHandlers
>()("OrderPaymentHandlers") {
  static make(
    byKind: HandlersByKind,
    findKind: (
      orderId: OrderId
    ) => Effect.Effect<OrderKind | undefined, EffectDrizzleQueryError>
  ): IOrderPaymentHandlers {
    return {
      byKind,
      forOrder: (orderId) =>
        findKind(orderId).pipe(Effect.map((kind) => kind && byKind[kind])),
    };
  }
}
