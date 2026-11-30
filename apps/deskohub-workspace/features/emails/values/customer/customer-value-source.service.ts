import {
  AdministrationCustomerActivity,
  AdministrationCustomerProfile,
} from "@deskohub/workspace-admin-api";
import {
  CustomerValueMissing,
  CustomerValueRejected,
  CustomerValueSource,
  CustomerValueUnauthorized,
  CustomerValueUnavailable,
  type ICustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/customer-value-source";
import { Effect, Layer, Match, Option, Schema } from "effect";
import { AdministrationService } from "@/features/administration/administration.service";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  type AdminCustomerProfile,
  DiscountAdministration,
} from "@/features/discounts/admin/discount-administration.service";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";

/** The profile and activity loaders, each run after `authorize` admits the read. */
const customerValueLoaders = Effect.fn("CustomerValueSource.loaders")(
  function* (
    authorize: Effect.Effect<
      void,
      CustomerValueUnauthorized | CustomerValueUnavailable
    >
  ) {
    const discounts = yield* DiscountAdministration;
    const administration = yield* AdministrationService;
    return {
      profile: Effect.fn("CustomerValueSource.profile")(
        (input: { readonly customerId: DotyposCustomerId }) =>
          authorize.pipe(
            Effect.andThen(() =>
              discounts.loadCustomerProfile(input).pipe(
                Effect.mapError((error) =>
                  Match.value(error).pipe(
                    Match.tagsExhaustive({
                      DiscountAdminNotFoundError: () =>
                        new CustomerValueMissing({
                          reason: "customer-not-found",
                        }),
                      DotyposRejected: () =>
                        new CustomerValueRejected({
                          reason: "source-rejected",
                        }),
                      DotyposUnavailable: () =>
                        new CustomerValueUnavailable({ source: "profile" }),
                      EffectDrizzleQueryError: () =>
                        new CustomerValueUnavailable({ source: "profile" }),
                      SqlError: () =>
                        new CustomerValueUnavailable({ source: "profile" }),
                    })
                  )
                )
              )
            ),
            Effect.map(customerProfileWireInput),
            Effect.flatMap((profile) =>
              Schema.decodeUnknownEffect(AdministrationCustomerProfile)(
                profile
              ).pipe(
                Effect.mapError(
                  () => new CustomerValueRejected({ reason: "invalid-data" })
                )
              )
            )
          )
      ),
      activity: Effect.fn("CustomerValueSource.activity")(
        ({ customerId }: { readonly customerId: DotyposCustomerId }) =>
          authorize.pipe(
            Effect.andThen(() =>
              administration.loadCustomerActivityStrict(customerId).pipe(
                Effect.mapError((error) =>
                  Match.value(error).pipe(
                    Match.tagsExhaustive({
                      WorkspaceReservationDetailsMalformedError: () =>
                        new CustomerValueRejected({ reason: "invalid-data" }),
                      AdministrationListSourceUnavailableError: () =>
                        new CustomerValueUnavailable({ source: "activity" }),
                      EffectDrizzleQueryError: () =>
                        new CustomerValueUnavailable({ source: "activity" }),
                    })
                  )
                )
              )
            ),
            Effect.flatMap((activity) =>
              Schema.decodeUnknownEffect(AdministrationCustomerActivity)(
                activity
              ).pipe(
                Effect.mapError(
                  () => new CustomerValueRejected({ reason: "invalid-data" })
                )
              )
            )
          )
      ),
    } satisfies ICustomerValueSource;
  }
);

/** Reads for an administrator; every read rechecks the current administrator's grant. */
export const administratorCustomerValueSource = Layer.effect(
  CustomerValueSource,
  Effect.gen(function* () {
    const grants = yield* AccountRoleGrants;
    return yield* customerValueLoaders(
      Effect.serviceOption(CurrentAdministrator).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new CustomerValueUnauthorized()),
            onSome: (actor) =>
              grants
                .has({ accountId: actor.accountId, role: "administrator" })
                .pipe(
                  Effect.mapError(
                    () =>
                      new CustomerValueUnavailable({
                        source: "authorization",
                      })
                  ),
                  Effect.filterOrFail(
                    Boolean,
                    () => new CustomerValueUnauthorized()
                  )
                ),
          })
        )
      )
    );
  })
);

/**
 * Reads for server-side recipient preparation of a delivery an administrator
 * already authorized. It has no request actor, so never provide it to a
 * route, action, or other request handler.
 */
export const deliveryCustomerValueSource = Layer.effect(
  CustomerValueSource,
  customerValueLoaders(Effect.void)
);

const administrationReads = Layer.mergeAll(
  DiscountAdministration.Live,
  AdministrationService.Live
);

export const administratorCustomerValueSourceLive =
  administratorCustomerValueSource.pipe(
    Layer.provide(Layer.mergeAll(AccountRoleGrants.Live, administrationReads))
  );

export const deliveryCustomerValueSourceLive = deliveryCustomerValueSource.pipe(
  Layer.provide(administrationReads)
);

// Match the administration wire boundary, then let its schema discard internal-only fields.
const customerProfileWireInput = (profile: AdminCustomerProfile) => ({
  ...profile,
  codes: profile.codes.map((code) => ({
    ...code,
    validFrom: code.validFrom?.toString() ?? null,
    validUntil: code.validUntil?.toString() ?? null,
    createdAt: code.createdAt.toString(),
    updatedAt: code.updatedAt.toString(),
  })),
  claims: profile.claims.map((claim) => ({
    ...claim,
    reservationExpiresAt: claim.reservationExpiresAt.toString(),
    reservedAt: claim.reservedAt.toString(),
    redeemedAt: claim.redeemedAt?.toString() ?? null,
    releasedAt: claim.releasedAt?.toString() ?? null,
  })),
  vouchers: profile.vouchers.map((voucher) => ({
    ...voucher,
    validFrom: voucher.validFrom?.toString() ?? null,
    validUntil: voucher.validUntil?.toString() ?? null,
    createdAt: voucher.createdAt.toString(),
    updatedAt: voucher.updatedAt.toString(),
  })),
  voucherClaims: profile.voucherClaims.map((claim) => ({
    ...claim,
    reservationExpiresAt: claim.reservationExpiresAt.toString(),
    reservedAt: claim.reservedAt.toString(),
    redeemedAt: claim.redeemedAt?.toString() ?? null,
    releasedAt: claim.releasedAt?.toString() ?? null,
  })),
});
