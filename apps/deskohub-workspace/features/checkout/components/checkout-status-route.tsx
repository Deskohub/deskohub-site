import { getOrderAccessUpdate } from "@deskohub/workspace-domain/features/checkout/access-update";
import { isPassWithdrawalStatus } from "@deskohub/workspace-domain/features/passes/pass-checkout";
import { Effect, Layer, Option, Schema } from "effect";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { getAccountSignInPath } from "@/features/account/routes";
import { continueReservationPayment } from "@/features/checkout/actions/continue-reservation-payment";
import {
  CheckoutStatusService,
  loadCheckoutStatusPage,
} from "@/features/checkout/backend/checkout";
import type { CheckoutStatusPageInput } from "@/features/checkout/backend/checkout/checkout-status-page.server";
import {
  getReservationStatusSignInPath,
  isStatusViewerSignedOut,
} from "@/features/checkout/backend/checkout/checkout-status-sign-in";
import {
  loadCheckoutStatusRemotely,
  loadInstalledCheckoutStatus,
} from "@/features/checkout/backend/checkout/checkout-status-transport.server";
import {
  getPublicReservationPaymentAccount,
  publicReservationPaymentAccountServices,
} from "@/features/checkout/backend/checkout/public-reservation-payment-account";
import {
  publicReservationPaymentStatusServices,
  readAuthorPaymentStatus,
} from "@/features/checkout/backend/checkout/public-reservation-payment-status.server";
import { checkoutStatusTraits } from "@/features/checkout/checkout-status-kind";
import { CheckoutFlowLayout } from "@/features/checkout/components/checkout-flow-layout";
import { CheckoutPaymentWindowCoordinator } from "@/features/checkout/components/checkout-payment-window";
import { CheckoutStatusPage } from "@/features/checkout/components/checkout-status-page";
import { CheckoutStatusPageSkeleton } from "@/features/checkout/components/checkout-status-page-skeleton";
import { CheckoutStatusReferralCodeSettlement } from "@/features/checkout/components/checkout-status-referral-code-settlement";
import type { Locale } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { loadOrderKind } from "@/features/order/backend/order-kind";
import { orderIdSchema } from "@/features/order/order";
import { isCoworkPassesPageOpenAfterConnection } from "@/features/passes/backend/cowork-passes-release-gate.server";
import { loadEntryPackStatusPage } from "@/features/passes/backend/entry-pack-status";
import { EntryPackStatusPage } from "@/features/passes/components/entry-pack-status-page";
import { addReservationInvitees } from "@/features/reservation/actions/add-reservation-invitees";
import { resendReservationInvitation } from "@/features/reservation/actions/resend-reservation-invitation";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { reservationStatusPath } from "@/features/reservation/routes";
import {
  readInstalledWithdrawalEntry,
  readPassWithdrawalEntry,
  readReservationWithdrawalEntry,
} from "@/features/withdrawal/backend/withdrawal-entry.server";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import {
  runWorkspaceEffect,
  runWorkspaceEffectOrElse,
} from "@/shared/backend/workspace-effect";
import { RouteAutoRefresh } from "@/shared/components/route-auto-refresh";
import {
  activeScopedPreviewRequest,
  checkoutBackend,
} from "@/shared/rpc/workspace-backend-preview.server";
import {
  getSearchParamsDecoder,
  type SearchParamsRecord,
} from "@/shared/utils";

type CheckoutStatusPresentation = "page" | "modal";

type CheckoutStatusRouteProps = {
  readonly params: Promise<{ orderId: string }>;
  readonly searchParams: Promise<SearchParamsRecord>;
  readonly presentation?: CheckoutStatusPresentation;
};

const decodeCheckoutStatusParams = Schema.decodeUnknownOption(
  Schema.Struct({ orderId: workspaceReservationIdSchema })
);
const decodePassOrderId = Schema.decodeUnknownOption(orderIdSchema);

const decodeCheckoutStatusSearchParams = getSearchParamsDecoder(
  Schema.Struct({
    outcome: Schema.optional(Schema.Literals(["success", "cancelled"])),
  })
);

export function CheckoutStatusRoute({
  params,
  searchParams,
  presentation = "page",
}: CheckoutStatusRouteProps) {
  return runWithRequestLocale((locale) => (
    <>
      <CheckoutPaymentWindowCoordinator />
      <Suspense
        fallback={
          <CheckoutStatusFallback locale={locale} presentation={presentation} />
        }
      >
        <CheckoutStatusContent
          params={params}
          presentation={presentation}
          searchParams={searchParams}
        />
      </Suspense>
    </>
  ));
}

async function CheckoutStatusContent({
  params,
  presentation,
  searchParams,
}: {
  readonly params: Promise<{ orderId: string }>;
  readonly presentation: CheckoutStatusPresentation;
  readonly searchParams: Promise<SearchParamsRecord>;
}) {
  const decodedParams = decodeCheckoutStatusParams(await params);
  const { orderId } = Option.getOrElse(decodedParams, () => notFound());

  return runWithRequestLocale(async (locale) => {
    await connection();
    const request = { locale, orderId, presentation, searchParams };
    const scope = await activeScopedPreviewRequest().pipe(
      runWorkspaceEffect("checkout.status.scope")
    );
    if (scope) {
      const page = await loadInstalledCheckoutStatus(
        {
          locale,
          orderId,
          requestHeaders: await headers(),
          returnOutcome: (await statusOutcome(searchParams)) ?? "unknown",
        },
        scope.binding
      ).pipe(runWorkspaceEffect("checkout.status.installed"));
      return page.kind === "pass-purchase"
        ? renderEntryPackStatus({ ...request, installed: true })
        : renderReservationStatus(request, page);
    }
    // A missing order still belongs to the reservation page, including review holds.
    return (await loadOrderKind(orderId)) === "pass-purchase"
      ? renderEntryPackStatus(request)
      : renderReservationStatus(request);
  });
}

type PageRequest = {
  readonly locale: Locale;
  readonly orderId: WorkspaceReservationId;
  readonly presentation: CheckoutStatusPresentation;
  readonly searchParams: Promise<SearchParamsRecord>;
};

const statusOutcome = async (searchParams: Promise<SearchParamsRecord>) =>
  Option.getOrUndefined(decodeCheckoutStatusSearchParams(await searchParams))
    ?.outcome;

async function renderEntryPackStatus({
  locale,
  orderId,
  presentation,
  searchParams,
  installed = false,
}: PageRequest & { readonly installed?: boolean }) {
  const id = Option.getOrElse(decodePassOrderId(orderId), () => notFound());
  const status = await loadEntryPackStatusPage(id, await headers(), locale);
  if (status.status === "not_found") notFound();
  if (status.status === "sign_in") {
    const outcome = await statusOutcome(searchParams);
    const path = `/${locale}${reservationStatusPath}/${id}`;
    redirect(
      getAccountSignInPath(
        locale,
        outcome ? `${path}?${new URLSearchParams({ outcome })}` : path
      )
    );
  }

  const contract = {
    kind: status.entryCount === null ? "unlimited-pass" : "entry-pack",
    id,
  } as const;
  const withdrawalInput = {
    contract,
    locale,
    offerWithdrawal: status.status !== "cancelled",
  };
  const withdrawal = isPassWithdrawalStatus(status)
    ? await (installed
        ? readInstalledWithdrawalEntry({
            ...withdrawalInput,
            recordedRefund: status.recordedRefund,
          })
        : readPassWithdrawalEntry(withdrawalInput)
      ).pipe(runWorkspaceEffect("passes.status.withdrawal"))
    : undefined;

  return (
    <EntryPackStatusPage
      allowPurchaseContinuation={
        (status.status === "not_started" ||
          ("retryPath" in status && status.retryPath !== undefined)) &&
        (await isCoworkPassesPageOpenAfterConnection())
      }
      locale={locale}
      presentation={presentation}
      status={status}
      withdrawal={withdrawal}
    />
  );
}

async function loadReservationStatus(
  { locale, orderId }: PageRequest,
  returnOutcome: CheckoutStatusPageInput["returnOutcome"]
) {
  const cookieStore = await cookies();
  const requestHeaders = await headers();
  const accessCookie = readReservationAccessCookie(cookieStore, orderId);
  const pageInput: CheckoutStatusPageInput = {
    accessCookie,
    locale,
    orderId,
    requestHeaders,
    returnOutcome,
  };
  const loadLocalStatus = Effect.gen(function* () {
    const service = yield* CheckoutStatusService;
    const authorization = yield* ReservationAuthorizationService;
    return yield* loadCheckoutStatusPage(service, authorization, pageInput);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        CheckoutStatusService.Live,
        ReservationAuthorizationService.Live
      ).pipe(Layer.provide(VercelQueuePublisher))
    )
  );
  const loadStatus = Effect.gen(function* () {
    const { transport, preview } = yield* checkoutBackend;
    return transport === "local"
      ? yield* loadLocalStatus
      : yield* loadCheckoutStatusRemotely(pageInput, preview);
  }).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Checkout status load failed", {
        orderId,
        returnOutcome,
        cause,
      })
    )
  );
  return Effect.all(
    [
      loadStatus,
      readReservationWithdrawalEntry({ reservationId: orderId, locale }),
    ],
    { concurrency: "unbounded" }
  ).pipe(runWorkspaceEffect("checkout.status.load"));
}

type InstalledReservation = Extract<
  Effect.Success<ReturnType<typeof loadInstalledCheckoutStatus>>,
  { readonly kind: "reservation" }
>;

async function renderReservationStatus(
  request: PageRequest,
  installed?: InstalledReservation
) {
  const { orderId, locale, presentation, searchParams } = request;
  const outcome = await statusOutcome(searchParams);
  const [status, withdrawal] = installed
    ? ([
        installed.status,
        await readInstalledWithdrawalEntry({
          contract: { kind: "reservation", id: orderId },
          locale,
          offerWithdrawal: installed.status.status === "fulfilled",
          recordedRefund: installed.recordedRefund,
        }).pipe(runWorkspaceEffect("checkout.status.withdrawal")),
      ] as const)
    : await loadReservationStatus(request, outcome ?? "unknown");
  // A signed-out visitor, such as one following the link in the author's
  // email, signs in and comes back instead of seeing "not found".
  if (
    status.status === "not_found" &&
    (installed?.signInRequired ?? (await isSignedOut()))
  ) {
    redirect(getReservationStatusSignInPath(locale, orderId, outcome));
  }
  // Installed preview orders use mock payments and have no Fio account.
  const paymentMethods =
    !installed &&
    presentation === "page" &&
    (status.status === "pending" ||
      status.status === "payment_pending_delayed") &&
    status.paymentStatus === "pending" &&
    !status.reviewSandbox
      ? await getPublicReservationPaymentAccount().pipe(
          Effect.flatMap((account) =>
            account
              ? readAuthorPaymentStatus(orderId, locale).pipe(
                  Effect.provide(publicReservationPaymentStatusServices)
                )
              : Effect.succeed(undefined)
          ),
          Effect.provide(publicReservationPaymentAccountServices),
          runWorkspaceEffectOrElse("checkout.status.payment-methods", {
            failureCode: "reservation_payment_methods_unavailable",
            orElse: () => undefined,
          })
        )
      : undefined;
  return (
    <>
      <RouteAutoRefresh
        enabled={
          Boolean(paymentMethods) ||
          checkoutStatusTraits[status.status].autoRefresh ||
          getOrderAccessUpdate(status) === "pending"
        }
        refreshAt={
          paymentMethods?.expiresAt ??
          (status.status !== "not_found" &&
          status.kind === "table" &&
          withdrawal.status !== "withdrawn"
            ? status.inviteeAdditionEndsAt?.toString()
            : undefined)
        }
      />
      <CheckoutStatusReferralCodeSettlement
        {...(installed && { settledByBackend: installed.forgetReferral })}
        status={status.status}
        {...(status.status === "reservation_cancelled" && {
          paymentStatus: status.paymentStatus,
        })}
      />
      <CheckoutStatusPage
        addInvitees={addReservationInvitees}
        locale={locale}
        paymentMethods={
          paymentMethods && {
            cardAvailable: paymentMethods.cardAvailable,
            continuePaymentAction: continueReservationPayment,
            expiresAt: paymentMethods.expiresAt,
            qrPayment: paymentMethods.qrPayment,
          }
        }
        presentation={presentation}
        resendInvitation={resendReservationInvitation}
        status={status}
        withdrawal={
          withdrawal.status === "offered" && status.status !== "fulfilled"
            ? { status: "none" }
            : withdrawal
        }
      />
    </>
  );
}

const isSignedOut = () =>
  isStatusViewerSignedOut().pipe(
    Effect.provide(CurrentCustomerAccount.Live),
    runWorkspaceEffect("checkout.status.viewer")
  );

function CheckoutStatusFallback({
  locale,
  presentation,
}: {
  readonly locale: Locale;
  readonly presentation: CheckoutStatusPresentation;
}) {
  const skeleton = (
    <CheckoutStatusPageSkeleton locale={locale} presentation={presentation} />
  );

  if (presentation === "modal") return skeleton;

  return (
    <CheckoutFlowLayout activeStepKey="complete" locale={locale}>
      {skeleton}
    </CheckoutFlowLayout>
  );
}
