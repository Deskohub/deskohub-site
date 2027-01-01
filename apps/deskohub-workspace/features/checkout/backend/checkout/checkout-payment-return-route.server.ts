import { findPaymentReturnAppDestination } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-return-app-destination";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option, Schema } from "effect";
import { NextResponse } from "next/server";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  type PaymentReturnTarget,
  passPaymentReturnTargetParam,
  paymentReturnTargets,
} from "@/features/checkout/payment-return-target";
import type { Locale } from "@/features/i18n";
import { getLocalizedParamsDecoder } from "@/features/i18n/server/route-params";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";
import { publicUrl } from "@/shared/deployment/public-origin";
import {
  activeScopedPreviewRedirect,
  type ScopedPreviewRedirect,
  scopedReservationStatusUrl,
} from "@/shared/rpc/preview-frontend-redirect.server";
import {
  checkoutBackend,
  failPreviewBackend,
} from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { getSearchParamsDecoder } from "@/shared/utils";
import type { CheckoutStatusReturnOutcome } from "./checkout-status.service";
import { getReservationStatusPath } from "./reservation-status-url";

type LocalizedCheckoutPaymentRouteContext = {
  readonly params: Promise<{ locale: string; orderId: string }>;
};

type CheckoutPaymentReturn = {
  readonly locale: Locale;
  readonly orderId: WorkspaceReservationId;
  readonly outcome: CheckoutStatusReturnOutcome;
  readonly passReturnTarget: PaymentReturnTarget | undefined;
};

const decodeCheckoutPaymentParams = getLocalizedParamsDecoder({
  orderId: workspaceReservationIdSchema,
});

const decodeCheckoutPaymentSearchParams = getSearchParamsDecoder(
  Schema.Struct({
    outcome: Schema.Literals(["success", "cancelled"]),
  })
);
const decodePassReturnTarget = Schema.decodeUnknownOption(
  Schema.Literals(paymentReturnTargets)
);

const decodeCheckoutPaymentReturn = Effect.fn("decodeCheckoutPaymentReturn")(
  function* (
    request: Request,
    { params }: LocalizedCheckoutPaymentRouteContext
  ) {
    const decodedParams = decodeCheckoutPaymentParams(
      yield* Effect.promise(() => params)
    );
    const routeParams = Option.getOrUndefined(decodedParams);
    if (!routeParams) return Option.none<CheckoutPaymentReturn>();

    const { locale, orderId } = routeParams;
    const searchParams = new URL(request.url).searchParams;
    const { outcome } = Option.getOrElse(
      decodeCheckoutPaymentSearchParams(Object.fromEntries(searchParams)),
      () => ({ outcome: "unknown" as const })
    );

    const passTargets = searchParams.getAll(passPaymentReturnTargetParam);
    const passReturnTarget =
      passTargets.length === 1
        ? Option.getOrUndefined(decodePassReturnTarget(passTargets[0]))
        : undefined;
    return Option.some({ locale, orderId, outcome, passReturnTarget });
  }
);

type PaymentReturnLookup = Parameters<
  typeof findPaymentReturnAppDestination
>[0];

type LocalAppDestinationLookup<R> = (
  lookup: PaymentReturnLookup
) => Effect.Effect<Option.Option<string>, never, R>;

const findLocalPaymentReturnAppDestination: LocalAppDestinationLookup<never> = (
  lookup
) =>
  findPaymentReturnAppDestination(lookup).pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceReservationRepository.Live,
        WorkspaceDatabase.Default
      )
    )
  );

const scopedUnavailableResponse = () =>
  new NextResponse(null, {
    status: 503,
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
    },
  });

const confirmScopedOrigin = Effect.fn(
  "checkout.paymentReturn.confirmScopedOrigin"
)(function* (initial: Option.Option<ScopedPreviewRedirect>) {
  if (Option.isSome(initial)) {
    const current = yield* activeScopedPreviewRedirect(initial.value.binding);
    if (Option.isNone(current)) {
      return yield* failPreviewBackend({ reason: "authorization" });
    }
    return Option.some(current.value.origin);
  }
  const current = yield* activeScopedPreviewRedirect();
  if (Option.isSome(current)) {
    return yield* failPreviewBackend({ reason: "authorization" });
  }
  return Option.none<URL>();
});

/**
 * The app screen the return goes to, when its order names one. Any failure,
 * transport included, returns to the site's status page, which works in any
 * browser.
 */
const findAppDestination = Effect.fn("checkout.paymentReturn.appDestination")(
  function* <R>(
    { locale, orderId, passReturnTarget }: CheckoutPaymentReturn,
    findLocal: LocalAppDestinationLookup<R>
  ) {
    const lookup = { orderId, ...(passReturnTarget && { passReturnTarget }) };
    const { transport, preview } = yield* checkoutBackend;
    if (transport === "local") {
      return yield* findLocal(lookup);
    }
    const { destination } = yield* withWorkspaceRpcClient(
      RequestCaller.public(locale),
      preview,
      (client) => client.paymentReturnDestination(lookup)
    );
    return Option.fromUndefinedOr(destination);
  },
  Effect.catch((cause) =>
    Effect.logWarning(
      "Payment return destination lookup failed; returning to the site status page",
      { errorTag: cause._tag }
    ).pipe(Effect.as(Option.none<string>()))
  )
);

const redirectCheckoutPaymentReturn = Effect.fn(
  "checkout.redirectCheckoutPaymentReturn"
)(
  function* <R>(
    request: Request,
    input: CheckoutPaymentReturn,
    findLocal: LocalAppDestinationLookup<R>
  ) {
    const initialScope = yield* activeScopedPreviewRedirect();
    const appDestination = yield* findAppDestination(input, findLocal);
    const scopedOrigin = yield* confirmScopedOrigin(initialScope);
    const destination = Option.getOrElse(appDestination, () =>
      Option.match(scopedOrigin, {
        onSome: (origin) =>
          scopedReservationStatusUrl(origin, {
            locale: input.locale,
            orderId: input.orderId,
            outcome: input.outcome,
          }),
        onNone: () =>
          publicUrl(
            getReservationStatusPath({
              locale: input.locale,
              orderId: input.orderId,
              outcome: input.outcome,
              setBypassCookie: true,
            }),
            request.url
          ),
      })
    );
    // Provider returns may lack cookies; the status page owns authorization and reconciliation.
    const response = NextResponse.redirect(destination);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  },
  Effect.catchTag("PreviewBackendUnavailable", () =>
    Effect.succeed(scopedUnavailableResponse())
  )
);

const respondToCheckoutPaymentReturn = <R>(
  request: Request,
  context: LocalizedCheckoutPaymentRouteContext,
  findLocal: LocalAppDestinationLookup<R>
) =>
  decodeCheckoutPaymentReturn(request, context).pipe(
    Effect.flatMap((decoded) =>
      decoded.pipe(
        Option.map((input) =>
          redirectCheckoutPaymentReturn(request, input, findLocal)
        ),
        Option.getOrElse(() =>
          Effect.succeed(new NextResponse(null, { status: 404 }))
        )
      )
    )
  );

/**
 * Sends a hosted payment's return on to the app the checkout came from, or to
 * the site's status page. Local callers supply the database and reservation
 * repository. The destination reconciles the payment independently of any
 * outcome in the return URL.
 */
export const handleCheckoutPaymentReturn = (
  request: Request,
  context: LocalizedCheckoutPaymentRouteContext
) =>
  respondToCheckoutPaymentReturn(
    request,
    context,
    findPaymentReturnAppDestination
  );

export const checkoutPaymentReturnGet = defineWorkspaceRoute(
  {
    operation: "checkout.payment-return",
    cancellation: "continue-after-disconnect",
    caller: "client",
  },
  (request, context: LocalizedCheckoutPaymentRouteContext) =>
    respondToCheckoutPaymentReturn(
      request,
      context,
      findLocalPaymentReturnAppDestination
    )
);
