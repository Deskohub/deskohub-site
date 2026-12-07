import type { PaymentReturnTarget } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { Context, type Effect } from "effect";

/**
 * Where a hosted payment's return sends the customer of an app checkout of a
 * pass purchase, and the `statusUrl` its submission answers. Each runtime
 * resolves it against the origin it serves.
 */
export class PaymentReturnDestination extends Context.Service<
  PaymentReturnDestination,
  {
    readonly passPurchase: (input: {
      readonly target: PaymentReturnTarget;
      readonly orderId: OrderId;
    }) => Effect.Effect<string>;
  }
>()("@deskohub-workspace/checkout/PaymentReturnDestination") {}
