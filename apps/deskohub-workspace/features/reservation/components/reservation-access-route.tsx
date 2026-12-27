import type {
  ReservationAccessState,
  UnlimitedAccessState,
} from "@deskohub/workspace-rpc";
import { Effect, Option, Schema } from "effect";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { getAccountSignInPath } from "@/features/account/routes";
import { CheckoutFlowPageSkeleton } from "@/features/checkout/components/checkout-flow-page-skeleton";
import { type Locale, m } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { loadOrderKind } from "@/features/order/backend/order-kind";
import { type OrderId, orderIdSchema } from "@/features/order/order";
import { isCoworkPassesPageOpenAfterConnection } from "@/features/passes/backend/cowork-passes-release-gate.server";
import { loadUnlimitedAccessPage } from "@/features/passes/backend/unlimited-access";
import { getUnlimitedAccessCookieName } from "@/features/passes/backend/unlimited-access-capability";
import { UnlimitedAccessPage } from "@/features/passes/components/unlimited-access-page";
import { getUnlimitedAccessPath } from "@/features/passes/routes";
import type { UnlimitedAccessView } from "@/features/passes/unlimited-access";
import {
  ReservationAccessService,
  type ReservationAccessViewModel,
} from "@/features/reservation/backend/reservation-access.service";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { readReservationInvitationCookie } from "@/features/reservation/backend/reservation-invitation-capability";
import { ReservationAccessPage } from "@/features/reservation/components/reservation-access-page";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";
import { protectedReservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { plainDateStringSchema } from "@/shared/utils/temporal";

type ReservationAccessPresentation = "page" | "modal";

type ReservationAccessRouteProps = {
  readonly params: Promise<{ orderId: string }>;
  readonly presentation?: ReservationAccessPresentation;
};

const decodeReservationAccessParams = Schema.decodeUnknownOption(
  Schema.Struct({ orderId: workspaceReservationIdSchema })
);

/** A failed read asks to try later, so an open page can keep what it shows. */
const orReadFailure = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  read.pipe(
    Effect.tapError(() => Effect.logError("Reservation access read failed")),
    Effect.orElseSucceed(
      () => ({ state: "unavailable", reason: "lookup-failed" }) as const
    )
  );

export function ReservationAccessRoute({
  params,
  presentation = "page",
}: ReservationAccessRouteProps) {
  return runWithRequestLocale((locale) => (
    <Suspense
      fallback={
        <ReservationAccessFallback
          locale={locale}
          presentation={presentation}
        />
      }
    >
      <ReservationAccessContent params={params} presentation={presentation} />
    </Suspense>
  ));
}

async function ReservationAccessContent({
  params,
  presentation,
}: {
  readonly params: Promise<{ orderId: string }>;
  readonly presentation: ReservationAccessPresentation;
}) {
  const decodedParams = decodeReservationAccessParams(await params);
  const { orderId } = Option.getOrElse(decodedParams, () => notFound());

  return runWithRequestLocale(async (locale) => {
    await connection();
    const { transport, preview } = await protectedReservationReadsBackend.pipe(
      runWorkspaceEffect("reservation.access.transport")
    );
    let access: ReservationAccessViewModel;
    if (transport === "local") {
      if ((await loadOrderKind(orderId)) === "pass-purchase") {
        return renderUnlimitedAccess(locale, orderId, async (passOrderId) =>
          loadUnlimitedAccessPage(
            passOrderId,
            await headers(),
            (await cookies()).get(getUnlimitedAccessCookieName(passOrderId))
              ?.value
          )
        );
      }
      access = await loadLocalReservationAccess({
        locale,
        orderId,
        requestHeaders: await headers(),
      });
    } else {
      const caller = RequestCaller.protectedReservation(
        await headers(),
        locale
      );
      const view = await withWorkspaceRpcClient(
        caller,
        preview,
        (client) => client.reservationAccessState({ orderId }),
        "protected-reservation"
      ).pipe(orReadFailure, runWorkspaceEffect("reservation.access.load"));
      if (view.state === "pass-purchase") {
        return renderUnlimitedAccess(locale, orderId, (passOrderId) =>
          withWorkspaceRpcClient(
            caller,
            preview,
            (client) => client.unlimitedAccessState({ orderId: passOrderId }),
            "protected-reservation"
          ).pipe(
            Effect.map(restoreUnlimitedAccessView),
            runWorkspaceEffect("passes.unlimitedAccess.load")
          )
        );
      }
      access = restoreReservationAccessView(view);
    }

    return (
      <ReservationAccessPage
        access={access}
        locale={locale}
        orderId={orderId}
        presentation={presentation}
      />
    );
  });
}

function restoreReservationAccessView(
  view: Exclude<typeof ReservationAccessState.Type, { state: "pass-purchase" }>
): ReservationAccessViewModel {
  if (view.state === "available") {
    return {
      ...view,
      accessStartsAt: Temporal.Instant.from(view.accessStartsAt),
      accessEndsAt: Temporal.Instant.from(view.accessEndsAt),
    };
  }
  if (view.state !== "unavailable" || !view.upcoming) return view;
  const { upcoming, viewer = "customer", teamTable } = view;
  return {
    ...upcoming,
    state: "upcoming",
    viewer,
    ...(teamTable && { teamTable }),
    codeShownFrom: Temporal.Instant.from(upcoming.codeShownFrom),
    accessStartsAt: Temporal.Instant.from(upcoming.accessStartsAt),
    accessEndsAt: Temporal.Instant.from(upcoming.accessEndsAt),
  };
}

type UnlimitedPageState =
  | UnlimitedAccessView
  | { readonly state: "sign-in" }
  | { readonly state: "not-found" };

function restoreUnlimitedAccessView(
  view: typeof UnlimitedAccessState.Type
): UnlimitedPageState {
  if (view.state === "sign-in" || view.state === "not-found") return view;
  const period = {
    tier: view.tier,
    validFrom: plainDateStringSchema.make(view.validFrom),
    validUntil: plainDateStringSchema.make(view.validUntil),
  };
  switch (view.state) {
    case "before-start":
      return { ...period, state: view.state };
    case "ended":
      return {
        ...period,
        state: view.state,
        ...(view.renewalOrderId && {
          renewalOrderId: orderIdSchema.make(view.renewalOrderId),
        }),
      };
    case "closed":
    case "retry":
      return {
        ...view,
        ...period,
        date: Temporal.PlainDate.from(view.date),
      };
    default:
      return {
        ...view,
        ...period,
        date: Temporal.PlainDate.from(view.date),
        endsAt: Temporal.Instant.from(view.endsAt),
      };
  }
}

async function renderUnlimitedAccess(
  locale: Locale,
  rawOrderId: string,
  load: (orderId: OrderId) => Promise<UnlimitedPageState>
) {
  const orderId = Option.getOrElse(
    Schema.decodeOption(orderIdSchema)(rawOrderId),
    () => notFound()
  );
  if (!(await isCoworkPassesPageOpenAfterConnection())) notFound();

  const access = await load(orderId);
  if (access.state === "sign-in") {
    redirect(
      getAccountSignInPath(locale, getUnlimitedAccessPath(locale, orderId))
    );
  }
  if (access.state === "not-found") notFound();

  return (
    <UnlimitedAccessPage access={access} locale={locale} orderId={orderId} />
  );
}

async function loadLocalReservationAccess({
  locale,
  orderId,
  requestHeaders,
}: {
  readonly locale: Locale;
  readonly orderId: WorkspaceReservationId;
  readonly requestHeaders: Headers;
}) {
  const cookieStore = await cookies();
  const accessCookie = readReservationAccessCookie(cookieStore, orderId);
  const invitationCookie = readReservationInvitationCookie(
    cookieStore,
    orderId
  );
  return Effect.flatMap(ReservationAccessService, (service) =>
    service.getAccess({ orderId, locale, accessCookie, invitationCookie })
  ).pipe(
    Effect.provide(ReservationAccessService.Live),
    // Authorization reads the session from these headers, never from
    // Next's `headers()` behind the request context.
    withWorkspaceRequestContext(requestHeaders),
    orReadFailure,
    runWorkspaceEffect("reservation.access.load")
  );
}

function ReservationAccessFallback({
  locale,
  presentation,
}: {
  readonly locale: Locale;
  readonly presentation: ReservationAccessPresentation;
}) {
  if (presentation === "page") {
    return (
      <CheckoutFlowPageSkeleton
        label={m.reservationAccessMetadataTitle({}, { locale })}
        locale={locale}
      />
    );
  }

  return (
    <output
      aria-busy="true"
      aria-label={m.reservationAccessMetadataTitle({}, { locale })}
      className="block bg-white p-6 text-navy-blue sm:p-10"
    >
      <div aria-hidden="true" className="flex items-center gap-4 sm:gap-6">
        <ShapedSkeleton
          shape="circle"
          tone="success"
          className="size-13 shrink-0 sm:size-16"
        />
        <div className="min-w-0 flex-1 space-y-5">
          <ShapedSkeleton shape="panel" className="h-12 w-full max-w-lg" />
          <ShapedSkeleton shape="line" className="h-5 w-full max-w-xl" />
          <ShapedSkeleton shape="line" className="h-5 w-3/4" />
        </div>
      </div>
    </output>
  );
}
