import {
  Caller,
  CheckoutRpcs,
  PayStateRejected,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Redacted, Schema } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { PayState, signedPayStateSchema } from "./backend/checkout/pay-state";
import {
  applyDiscountCodeToPayState,
  clearDiscountCodeFromPayState,
} from "./backend/checkout/pay-state-discount-code";
import { PayableCheckout } from "./backend/checkout/payable-checkout.service";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { checkoutDiscountRuntime } from "./checkout-discount-runtime";

const checkoutKeys = Layer.unwrap(
  Config.Redacted("CHECKOUT_PAY_STATE_KEYS").pipe(
    Effect.map((keyRing) =>
      SealedStateKeys.fromConfiguration(Redacted.value(keyRing))
    )
  )
);

const payableCheckout = PayableCheckout.Default.pipe(
  Layer.provide(
    Layer.mergeAll(PaymentAttemptRepository.Default, ContainerDotypos)
  ),
  Layer.provideMerge(checkoutKeys)
);

const discountMutation = <A extends object, E, R>(
  effect: Effect.Effect<A, E, R>,
  release: Parameters<typeof checkoutDiscountRuntime>[0]
) =>
  collectCacheInvalidation(
    effect.pipe(
      Effect.flatMap((result) =>
        Schema.decodeUnknownEffect(Schema.JsonObject)(
          Object.fromEntries(
            Object.entries(result).filter(([, value]) => value !== undefined)
          )
        )
      ),
      Effect.provide(
        checkoutDiscountRuntime(release).pipe(
          Layer.provideMerge(payableCheckout)
        )
      ),
      Effect.mapError(() => new PayStateRejected())
    )
  );

export const CheckoutRpcHandlers = CheckoutRpcs.toLayer(
  CheckoutRpcs.of({
    "Checkout.openPayState": Effect.fnUntraced(function* ({
      payState,
      reservationKind,
    }) {
      const { locale } = yield* Caller;
      const state = yield* PayState.open(payState, {
        locale,
        reservationKind,
      }).pipe(
        Effect.provide(checkoutKeys),
        Effect.mapError(() => new PayStateRejected())
      );
      return yield* Schema.encodeEffect(signedPayStateSchema)(state).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
        Effect.orDie
      );
    }),
    "Checkout.reissuePayState": Effect.fnUntraced(
      function* ({ payState, reservationKind }) {
        const { locale } = yield* Caller;
        const checkout = yield* PayableCheckout;
        const { state } = yield* checkout.open({
          payStateToken: payState,
          page: { locale, reservationKind },
        });
        if (state.changedKeys === undefined)
          return yield* new PayStateRejected();
        const { payUrl } = yield* PayState.reissue(state, { kind: "reviewed" });
        return { payUrl };
      },
      (effect) =>
        collectCacheInvalidation(
          effect.pipe(
            Effect.provide(payableCheckout),
            Effect.mapError(() => new PayStateRejected())
          )
        )
    ),
    "Checkout.applyDiscountCode": Effect.fnUntraced(function* ({
      payStateToken,
      submittedCode,
      release,
    }) {
      const { locale } = yield* Caller;
      return yield* discountMutation(
        applyDiscountCodeToPayState({ payStateToken, submittedCode, locale }),
        release
      );
    }),
    "Checkout.clearDiscountCode": Effect.fnUntraced(function* ({
      payStateToken,
      release,
    }) {
      const { locale } = yield* Caller;
      return yield* discountMutation(
        clearDiscountCodeFromPayState({ payStateToken, locale }),
        release
      );
    }),
  })
);
