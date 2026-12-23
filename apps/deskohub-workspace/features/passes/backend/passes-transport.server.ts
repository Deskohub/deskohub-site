import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type AccountEntryPackHoldings,
  type AccountUnlimitedPassHolding,
  type AccountUnlimitedPassHoldings,
  readAccountEntryPackHoldings,
  readAccountUnlimitedPassHoldings,
} from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import { cancelSessionUnlimitedAutoRenewal } from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management";
import { Effect, Layer } from "effect";
import { revalidateTag } from "next/cache";
import { after } from "next/server";
import { WorkspaceDatabase } from "@/db/database.service";
import { accountFailure } from "@/features/account/backend/account-transport.server";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { CustomerProfileService } from "@/features/account/backend/customer-profile.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { type OrderId, orderIdSchema } from "@/features/order";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { passesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { type PlainDate, plainDateStringSchema } from "@/shared/utils/temporal";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";
import { resolveEntryPackGiftInvitation } from "./entry-pack-gift";
import { requestEntryPackGiftResend } from "./entry-pack-gift-resend";
import { readUnlimitedPassStartDates } from "./unlimited-pass-start-dates";

const orderId = (value: string) => orderIdSchema.make(value);
const plainDate = (value: string) => plainDateStringSchema.make(value);

const customerCaller = (locale: SupportedLocale) =>
  Effect.map(currentRequestHeaders, (headers) =>
    RequestCaller.customer(headers, locale)
  );

/** A page read cannot update tags in place, so it expires them afterwards. */
const expireAfterResponse = <A>({
  result,
  invalidated,
}: {
  readonly result: A;
  readonly invalidated: readonly string[];
}) => {
  if (invalidated.length > 0) {
    after(() => {
      for (const tag of invalidated) revalidateTag(tag, "max");
    });
  }
  return result;
};

/** The Entry Packs the signed-in customer holds and the passes they gave. */
export const accountEntryPackHoldingsWithTransport = Effect.fnUntraced(
  function* (locale: SupportedLocale) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      return yield* readAccountEntryPackHoldings(
        CustomerProfileService.Live
      ).pipe(
        Effect.provide(
          Layer.mergeAll(CurrentCustomerAccount.Live, WorkspaceDatabase.Default)
        )
      );
    }

    const caller = yield* customerCaller(locale);
    return yield* withWorkspaceRpcClient(caller, preview, (client) =>
      client.accountEntryPacks()
    ).pipe(
      Effect.map((response): AccountEntryPackHoldings => {
        const holdings = expireAfterResponse(response);
        return holdings === "unavailable"
          ? holdings
          : {
              held: holdings.held.map((pack) => ({
                ...pack,
                orderId: orderId(pack.orderId),
                validUntil: plainDate(pack.validUntil),
              })),
              boughtForOthers: holdings.boughtForOthers.map((gift) => ({
                ...gift,
                orderId: orderId(gift.orderId),
              })),
            };
      }),
      // A review account holds no passes; any other refused session matches
      // the signed-out standing.
      Effect.catchTags({
        CallerForbidden: () =>
          Effect.succeed({
            held: [],
            boughtForOthers: [],
          } satisfies AccountEntryPackHoldings),
        CallerUnauthenticated: () => Effect.succeed("unavailable" as const),
        CallerDeletionPending: () => Effect.succeed("unavailable" as const),
        CallerEmailUnverified: () => Effect.succeed("unavailable" as const),
      })
    );
  }
);

/** The Unlimited Passes the signed-in customer holds. */
export const accountUnlimitedPassHoldingsWithTransport = Effect.fnUntraced(
  function* (locale: SupportedLocale) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      return yield* readAccountUnlimitedPassHoldings().pipe(
        Effect.provide(
          Layer.mergeAll(
            CurrentCustomerAccount.Live,
            WorkspaceDatabase.Default,
            SharedAvailabilityInventoryLive,
            WorkspaceDotyposLayer
          )
        )
      );
    }

    const caller = yield* customerCaller(locale);
    const noPasses = () => Effect.succeed<AccountUnlimitedPassHoldings>([]);
    return yield* withWorkspaceRpcClient(caller, preview, (client) =>
      client.accountUnlimitedPasses()
    ).pipe(
      Effect.map(
        (response): AccountUnlimitedPassHoldings =>
          expireAfterResponse(response).map(
            ({ autoRenewal, ...pass }): AccountUnlimitedPassHolding => ({
              ...pass,
              orderId: orderId(pass.orderId),
              firstDay: plainDate(pass.firstDay),
              lastDay: plainDate(pass.lastDay),
              ...(autoRenewal && {
                autoRenewal:
                  autoRenewal.status === "pending"
                    ? {
                        ...autoRenewal,
                        nextRenewalOn: plainDate(autoRenewal.nextRenewalOn),
                      }
                    : autoRenewal,
              }),
            })
          )
      ),
      // Any refused session holds no passes it can see here.
      Effect.catchTags({
        CallerForbidden: noPasses,
        CallerUnauthenticated: noPasses,
        CallerDeletionPending: noPasses,
        CallerEmailUnverified: noPasses,
      })
    );
  }
);

/**
 * The Unlimited Pass start dates. The caller checks the release first; the
 * signed-in buyer's unpaid predecessors release their holds.
 */
export const unlimitedPassStartDatesWithTransport = Effect.fnUntraced(
  function* (input: {
    readonly locale: SupportedLocale;
    readonly startsOn?: PlainDate;
    readonly predecessorOrderIds: ReadonlySet<OrderId>;
  }) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      const actor = yield* CurrentCustomerAccount;
      const session = input.predecessorOrderIds.size
        ? yield* actor.requireActive.pipe(
            Effect.catchTag(
              "CustomerAccountAccessError",
              () => Effect.undefined
            )
          )
        : undefined;
      return yield* readUnlimitedPassStartDates({
        ...(input.startsOn && { startsOn: input.startsOn }),
        ...(session && {
          buyerAccountId: session.accountId,
          predecessorOrderIds: input.predecessorOrderIds,
        }),
      });
    }

    const caller = yield* customerCaller(input.locale);
    const view = yield* withWorkspaceRpcClient(caller, preview, (client) =>
      client.unlimitedPassStartDates({
        ...(input.startsOn && { startsOn: input.startsOn }),
        ...(input.predecessorOrderIds.size > 0 && {
          predecessorOrderIds: [...input.predecessorOrderIds],
        }),
      })
    );
    if (view.status === "unavailable") return view;
    const dates = (values: readonly string[]) => values.map(plainDate);
    const workstation = view.starts["reserved-desk-workstation"];
    return {
      status: view.status,
      today: plainDate(view.today),
      lastStartDate: plainDate(view.lastStartDate),
      starts: {
        "open-space": dates(view.starts["open-space"]),
        "reserved-desk": dates(view.starts["reserved-desk"]),
        "reserved-desk-workstation": {
          "2x27-qhd": dates(workstation["2x27-qhd"]),
          "2x32-qhd": dates(workstation["2x32-qhd"]),
          "2x27-4k": dates(workstation["2x27-4k"]),
          "2x32-4k": dates(workstation["2x32-4k"]),
        },
      },
    };
  }
);

/** The invitation a gift link prefills sign-in with; never authenticates. */
export const entryPackGiftInvitationWithTransport = Effect.fnUntraced(
  function* (input: {
    readonly locale: SupportedLocale;
    readonly secret: string;
  }) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      return yield* resolveEntryPackGiftInvitation(input.secret).pipe(
        Effect.provide(
          Layer.merge(WorkspaceDatabase.Default, SealedStateKeys.Default)
        )
      );
    }

    const invitation = yield* withWorkspaceRpcClient(
      RequestCaller.public(input.locale),
      preview,
      (client) =>
        client.resolveEntryPackGiftInvitation({ secret: input.secret })
    );
    return invitation
      ? {
          orderId: orderId(invitation.orderId),
          email: invitation.email,
          holderAccountId: customerAccountIdSchema.make(
            invitation.holderAccountId
          ),
        }
      : undefined;
  }
);

/**
 * Queues a gift invitation again for the signed-in buyer. The release is
 * checked here; the backend refuses review accounts and other standings.
 */
export const entryPackInvitationResendWithTransport = Effect.fnUntraced(
  function* (input: {
    readonly locale: SupportedLocale;
    readonly orderId: OrderId;
  }) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      return yield* requestEntryPackGiftResend(input.orderId).pipe(
        Effect.provide(
          Layer.mergeAll(
            CurrentCustomerAccount.Live,
            CustomerAccountSections.Live,
            WorkspaceDatabase.Default
          )
        )
      );
    }

    const gate = yield* CoworkPassesReleaseGate;
    if (!(yield* gate.isOpen)) return "unavailable" as const;
    const caller = yield* customerCaller(input.locale);
    return yield* withWorkspaceRpcClient(caller, preview, (client) =>
      client.resendEntryPackInvitation({ orderId: input.orderId })
    );
  }
);

/** Stops the signed-in customer's Unlimited Pass renewal. */
export const unlimitedAutoRenewalCancellationWithTransport = Effect.fnUntraced(
  function* (input: {
    readonly locale: SupportedLocale;
    readonly orderId: OrderId;
  }) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      return yield* cancelSessionUnlimitedAutoRenewal(input.orderId).pipe(
        Effect.provide(
          Layer.mergeAll(
            WorkspaceDatabase.Default,
            WorkspaceEmailLayer,
            CustomerAccountSections.ForProvidedAuthentication
          ).pipe(Layer.provideMerge(CustomerAuthentication.Default))
        )
      );
    }

    const caller = yield* customerCaller(input.locale);
    return yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) => client.cancelUnlimitedAutoRenewal({ orderId: input.orderId }),
      "protected-reservation"
    ).pipe(Effect.mapError(accountFailure));
  }
);
