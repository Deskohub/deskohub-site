import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import {
  isCustomerLastReservationForKind,
  type ReservationCheckoutAccount,
} from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import { Effect } from "effect";
import type { WorkspaceReservationKind } from "@/features/reservation/reservation-kind";
import { revalidateInvalidatedTagsAfterResponse } from "@/shared/backend/cache-invalidation";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import {
  activeScopedPreviewRequest,
  type WorkspacePreviewBinding,
} from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/** The signed-in account as the installed preview's paired API reads it. */
const readFromPairedApi = Effect.fnUntraced(function* <
  Kind extends WorkspaceReservationKind,
>(kind: Kind, binding: WorkspacePreviewBinding) {
  // The API returns no copy, so the page's locale doesn't matter.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) {
    return {
      status: "signed-out",
    } satisfies ReservationCheckoutAccount<Kind>;
  }

  const account = yield* withWorkspaceRpcClient(
    caller,
    binding,
    (client) => client.reservationCheckoutAccount({ kind }),
    "protected-reservation"
  ).pipe(revalidateInvalidatedTagsAfterResponse);
  if (account.status !== "linked") return account;

  const { lastReservation, ...customer } = account.customer;
  return {
    status: "linked",
    customer: {
      ...customer,
      ...(lastReservation &&
        isCustomerLastReservationForKind(lastReservation, kind) && {
          lastReservation,
        }),
    },
  } satisfies ReservationCheckoutAccount<Kind>;
});

/**
 * The checkout account from an installed preview's paired API, or from
 * `ordinary` on every other website. An installed page whose request ended
 * or whose API can't answer is `unavailable`, never read by `ordinary`.
 */
export const reservationCheckoutAccountWithTransport = <
  Kind extends WorkspaceReservationKind,
  R,
>(
  kind: Kind,
  ordinary: Effect.Effect<ReservationCheckoutAccount<Kind>, never, R>
) =>
  activeScopedPreviewRequest().pipe(
    Effect.flatMap(
      (
        scoped
      ): Effect.Effect<
        ReservationCheckoutAccount<Kind>,
        Effect.Error<ReturnType<typeof readFromPairedApi>>,
        R
      > =>
        scoped === undefined
          ? ordinary
          : readFromPairedApi(kind, scoped.binding)
    ),
    Effect.tapError(() =>
      Effect.logWarning("The reservation page's account could not be loaded.", {
        code: "reservation.checkout-account.read",
      })
    ),
    Effect.orElseSucceed(
      (): ReservationCheckoutAccount<Kind> => ({ status: "unavailable" })
    )
  );
