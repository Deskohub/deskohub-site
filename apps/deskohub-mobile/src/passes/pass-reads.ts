import type {
  CustomerBookableCoworkTier,
  CustomerLocale,
  CustomerMonitorOption,
} from "@deskohub/workspace-customer-api";
import { Effect, Option } from "effect";
import { Atom } from "effect/reactivity";
import type { PragueDate } from "../booking/selection/prague-date";
import { refreshOnAccountConsentChange } from "../consent/account-consent-release";
import { CustomerApi } from "../customer-api/customer-api.service";
import { customerDataRuntime } from "../customer-api/customer-data-runtime";
import {
  customerRead,
  customerWrite,
  refreshAfterWrite,
  whenUnclear,
} from "../customer-api/customer-request";
import {
  type CustomerViewError,
  uncheckedReasonOf,
} from "../customer-api/customer-view-error";

const passes = Effect.map(Effect.service(CustomerApi), (api) => api.passes);
const workspaceRead = customerRead({ accountRead: false });

export const passCatalogAtom = customerDataRuntime.atom((get) =>
  Effect.flatMap(passes, (api) => api.listPassOffers()).pipe(
    workspaceRead,
    refreshOnAccountConsentChange(get)
  )
);

export const heldPassesAtom = Atom.family((locale: CustomerLocale) =>
  customerDataRuntime.atom((get) =>
    readHeldPasses(locale).pipe(refreshOnAccountConsentChange(get))
  )
);

const readHeldPasses = (locale: CustomerLocale) =>
  Effect.flatMap(passes, (api) => api.listPasses({ query: { locale } })).pipe(
    workspaceRead
  );

/** Automatic-renewal details for the signed-in customer. */
export const unlimitedAutoRenewalsAtom = Atom.family((locale: CustomerLocale) =>
  customerDataRuntime.atom((get) =>
    readUnlimitedAutoRenewals(locale).pipe(refreshOnAccountConsentChange(get))
  )
);

const readUnlimitedAutoRenewals = (locale: CustomerLocale) =>
  Effect.flatMap(passes, (api) =>
    api.getUnlimitedAutoRenewals({ query: { locale } })
  ).pipe(workspaceRead);

export const passBookingOptionsAtom = Atom.family(
  (key: {
    readonly date: PragueDate;
    readonly tier: CustomerBookableCoworkTier;
    readonly monitorOption?: CustomerMonitorOption;
    readonly stay?: "day" | "overnight";
  }) =>
    customerDataRuntime.atom((get) =>
      Effect.flatMap(passes, (api) =>
        api.getPassBookingOptions({ query: key })
      ).pipe(workspaceRead, refreshOnAccountConsentChange(get))
    )
);

export const unlimitedAccessAtom = Atom.family((passId: string) =>
  customerDataRuntime.atom(
    Effect.flatMap(passes, (api) =>
      api.getUnlimitedAccess({ params: { passId } })
    ).pipe(customerRead({ accountRead: true }))
  )
);

/** What resending a gift's invitation came to, as far as anyone knows. */
export interface PassInvitationResend {
  readonly status:
    | "queued"
    | "unavailable"
    /** The answer was unclear; the invitation can still be resent. */
    | "not-resent"
    /** The answer was unclear, and the gift doesn't tell. */
    | "unknown";
}

/**
 * A resend with an unclear answer, settled by the gift as it is now. Only a
 * gift that can be resent offers it, and queuing it holds the next one back.
 */
const settleInvitationResend = (passId: string, locale: CustomerLocale) =>
  readHeldPasses(locale).pipe(
    Effect.map(({ boughtForOthers }): PassInvitationResend => {
      const gift = boughtForOthers.find((entry) => entry.passId === passId);
      if (gift?.canResend === true) return { status: "not-resent" };
      return gift !== undefined &&
        !gift.claimed &&
        (gift.invitation === "pending" || gift.invitation === "sent")
        ? { status: "queued" }
        : { status: "unknown" };
    }),
    Effect.orElseSucceed((): PassInvitationResend => ({ status: "unknown" }))
  );

/** Sends a gift's invitation again and refreshes the customer's passes. */
export const resendPassInvitationAtom = customerDataRuntime.fn(
  (
    {
      passId,
      locale,
    }: { readonly passId: string; readonly locale: CustomerLocale },
    get
  ) =>
    Effect.flatMap(passes, (api) =>
      api.resendPassInvitation({ params: { passId } })
    ).pipe(
      customerWrite,
      Effect.map((answer): PassInvitationResend => answer),
      Effect.catchTags(
        whenUnclear(() => settleInvitationResend(passId, locale))
      ),
      refreshAfterWrite(get, [heldPassesAtom(locale)])
    )
);

/** What stopping a renewal came to, as far as anyone knows. */
export type AutoRenewalCancellation =
  | { readonly status: "cancelled" | "replaced" | "unavailable" }
  /** The answer was unclear, and the renewal is still on. */
  | { readonly status: "not-stopped" }
  /** The answer was unclear and so was the check, maybe for a `reason`. */
  | {
      readonly status: "unconfirmed";
      readonly reason: Option.Option<CustomerViewError>;
    };

/**
 * A stop with an unclear answer, settled by the renewals the customer has
 * now. It is never sent again on its own, but the customer may: stopping a
 * stopped renewal changes nothing.
 */
const settleCancellation = (orderId: string, locale: CustomerLocale) =>
  readUnlimitedAutoRenewals(locale).pipe(
    Effect.map(({ renewals }): AutoRenewalCancellation => {
      const renewal = renewals.find((entry) => entry.orderId === orderId);
      if (renewal === undefined)
        return { status: "unconfirmed", reason: Option.none() };
      if (renewal.status === "pending") return { status: "not-stopped" };
      return {
        status: renewal.reason === "replaced" ? "replaced" : "cancelled",
      };
    }),
    Effect.catch((failure) =>
      Effect.succeed<AutoRenewalCancellation>({
        status: "unconfirmed",
        reason: uncheckedReasonOf(failure),
      })
    )
  );

/** Stops future charges and refreshes the customer's displayed schedule. */
export const cancelUnlimitedAutoRenewalAtom = customerDataRuntime.fn(
  (
    {
      orderId,
      locale,
    }: { readonly orderId: string; readonly locale: CustomerLocale },
    get
  ) =>
    Effect.flatMap(passes, (api) =>
      api.cancelUnlimitedAutoRenewal({ params: { orderId } })
    ).pipe(
      customerWrite,
      Effect.map((answer): AutoRenewalCancellation => answer),
      Effect.catchTags(whenUnclear(() => settleCancellation(orderId, locale))),
      refreshAfterWrite(get, [unlimitedAutoRenewalsAtom(locale)])
    )
);
