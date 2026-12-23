import type { DotyposCustomerId } from "@deskohub/dotypos";
import {
  AdministrationCustomerActivity,
  AdministrationCustomerProfile,
} from "@deskohub/workspace-admin-api";
import type { AdministrationCustomerActivity as CustomerActivity } from "@deskohub/workspace-backend/features/administration/administration-customer-reads";
import { AccountRoleGrants } from "@deskohub/workspace-backend/features/administrators/backend/account-role-grants.service";
import { CurrentAdministrator } from "@deskohub/workspace-backend/features/administrators/backend/current-administrator";
import {
  type AdminCustomerProfile,
  DiscountAdministration,
} from "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service";
import {
  CustomerValueMissing,
  type CustomerValueRead,
  CustomerValueRejected,
  CustomerValueSource,
  CustomerValueUnauthorized,
  CustomerValueUnavailable,
  type ICustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/customer-value-source";
import {
  customerActivityIn,
  customerProfileIn,
} from "@deskohub/workspace-backend/features/emails/values/customer/localized-customer-details";
import type { WorkspaceReservationDetailsMalformedError } from "@deskohub/workspace-backend/features/reservation/backend/stored-reservation-details";
import type { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Match, Option, Schema } from "effect";

type CustomerActivityStrictLoader = (
  customerId: DotyposCustomerId
) => Effect.Effect<
  CustomerActivity,
  | EffectDrizzleQueryError
  | WorkspaceReservationDetailsMalformedError
  | AdministrationListSourceUnavailableError
>;

/** The administration's strict customer-activity read, which customer values depend on. */
export class CustomerActivityReads extends Context.Service<
  CustomerActivityReads,
  { readonly loadCustomerActivityStrict: CustomerActivityStrictLoader }
>()("@deskohub-workspace/emails/CustomerActivityReads") {}

/** The profile and activity loaders, each run after `authorize` admits the read. */
const customerValueLoaders = Effect.fn("CustomerValueSource.loaders")(
  function* (
    authorize: Effect.Effect<
      void,
      CustomerValueUnauthorized | CustomerValueUnavailable
    >
  ) {
    const discounts = yield* DiscountAdministration;
    const administration = yield* CustomerActivityReads;
    return {
      profile: Effect.fn("CustomerValueSource.profile")(
        ({ customerId, locale }: CustomerValueRead) =>
          authorize.pipe(
            Effect.andThen(() =>
              discounts.loadCustomerProfile({ customerId }).pipe(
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
            Effect.map((profile) => customerProfileIn(profile, locale)),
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
        ({ customerId, locale }: CustomerValueRead) =>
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
            Effect.map((activity) => customerActivityIn(activity, locale)),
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
 * already authorized. It has no request actor, so provide it only at queue and
 * cron entrypoints, never to a page, Server Action, or other request handler.
 */
export const deliveryCustomerValueSource = Layer.effect(
  CustomerValueSource,
  customerValueLoaders(Effect.void)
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
