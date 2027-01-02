import "server-only";

import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import type { Locale } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  type WorkspaceRpcClient,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  type CoworkCustomerPasses,
  loadCoworkCustomerPasses,
  type RestoredEntryPack,
  unreadCoworkCustomerPasses,
} from "./cowork-customer-passes";

const plainDate = (value: string) => plainDateStringSchema.make(value);

const fromWire = ({
  bookingPasses: { packs, claimedDates },
  passPurchaseOffered,
}: Effect.Success<
  ReturnType<WorkspaceRpcClient["coworkBookingPasses"]>
>): CoworkCustomerPasses => ({
  bookingPasses: {
    packs: packs.map(({ unavailableDates, ...pack }) => ({
      ...pack,
      id: orderIdSchema.make(pack.id),
      validFrom: plainDate(pack.validFrom),
      validUntil: plainDate(pack.validUntil),
      ...(unavailableDates && {
        unavailableDates: unavailableDates.map(plainDate),
      }),
    })),
    claimedDates: claimedDates.map(plainDate),
  },
  passPurchaseOffered,
});

const readCustomerPasses = Effect.fnUntraced(function* (
  locale: Locale,
  restored: RestoredEntryPack
) {
  // An installed request that has ended fails here, so it can't fall back to
  // this website's own database.
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    return yield* loadCoworkCustomerPasses(restored).pipe(
      Effect.provide(
        Layer.mergeAll(WorkspaceDatabase.Default, CurrentCustomerAccount.Live)
      )
    );
  }
  return yield* withWorkspaceRpcClient(
    RequestCaller.customer(yield* currentRequestHeaders, locale),
    scoped.binding,
    (client) => client.coworkBookingPasses(restored ? { restored } : {})
  ).pipe(Effect.map(fromWire));
});

/**
 * The customer's passes for the Cowork form: an installed preview asks its
 * paired API, any other website reads them itself. Passes that can't be read
 * are withheld.
 */
export const loadCoworkFormPasses = ({
  locale,
  restored,
}: {
  readonly locale: Locale;
  readonly restored: RestoredEntryPack;
}): Promise<CoworkCustomerPasses> =>
  readCustomerPasses(locale, restored).pipe(
    runWorkspaceEffectOrElse("cowork.load-booking-passes", {
      boundary: "page",
      failureCode: "cowork.booking-passes-unavailable",
      orElse: () => unreadCoworkCustomerPasses,
    })
  );
