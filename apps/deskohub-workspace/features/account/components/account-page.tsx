import type { AccountPasses } from "@/features/account/account-passes.server";
import type { AccountUnlimitedPasses } from "@/features/account/account-unlimited-passes.server";
import { AccountPassesPanel } from "@/features/account/components/account-passes";
import { AccountSignInRedirect } from "@/features/account/components/account-sign-in-redirect";
import { InvoiceHistoryPanel } from "@/features/account/components/billing/invoice-history";
import { SavedPaymentCards } from "@/features/account/components/billing/saved-payment-cards";
import { ReservationHistory } from "@/features/account/components/reservation-history";
import { SessionRefresh } from "@/features/account/components/session-refresh";
import {
  AccountUnavailableCard,
  SignedInAccount,
  type SignedInAccountState,
} from "@/features/account/components/signed-in-account";
import type {
  CustomerInvoiceHistory,
  CustomerReservationHistory,
  CustomerSavedCards,
} from "@/features/account/contracts";
import type { CustomerAccountPageState } from "@/features/account/page-data.server";
import type { Locale } from "@/features/i18n";

const accountPanels = {
  invoices: InvoiceHistoryPanel,
  paymentMethods: SavedPaymentCards,
  passes: AccountPassesPanel,
};
export type AccountPanelBindings = typeof accountPanels;

export function AccountPage({
  loadInvoiceHistory,
  loadPasses,
  loadSavedCards,
  locale,
  passPurchasesEnabled = true,
  state,
  unlimitedPasses = [],
}: {
  /**
   * Starts loading the account's invoice history. Only a linked or review
   * account's page calls it, and the history streams into the Billing
   * section without holding up the page.
   */
  readonly loadInvoiceHistory: () => Promise<CustomerInvoiceHistory>;
  readonly loadPasses?: () => Promise<AccountPasses>;
  /**
   * Starts loading the account's saved payment cards. Only a linked
   * account's page calls it, and the cards stream into the Billing section
   * without holding up the page.
   */
  readonly loadSavedCards?: () => Promise<CustomerSavedCards>;
  readonly locale: Locale;
  readonly passPurchasesEnabled?: boolean;
  readonly state: CustomerAccountPageState;
  readonly unlimitedPasses?: AccountUnlimitedPasses;
}) {
  if (state.kind === "unauthenticated") {
    return <AccountSignInRedirect locale={locale} />;
  }
  if (state.kind === "unavailable") {
    return <AccountUnavailableCard locale={locale} />;
  }

  // One read serves the Passes section and the history's packs and passes offer.
  const entryPacks =
    loadPasses && state.kind !== "deletion-pending" ? loadPasses() : undefined;

  return (
    <>
      <SessionRefresh />
      <SignedInAccount
        invoices={
          (state.kind === "linked" || state.kind === "review-account") && (
            <accountPanels.invoices
              history={loadInvoiceHistory()}
              locale={locale}
            />
          )
        }
        locale={locale}
        paymentMethods={
          state.kind === "linked" &&
          loadSavedCards && (
            <accountPanels.paymentMethods
              cards={loadSavedCards()}
              locale={locale}
            />
          )
        }
        passes={
          entryPacks && (
            <accountPanels.passes
              locale={locale}
              packs={entryPacks}
              purchasesEnabled={passPurchasesEnabled}
              unlimitedPasses={unlimitedPasses}
            />
          )
        }
        state={withRenderedReservations(
          state,
          locale,
          unlimitedPasses,
          passPurchasesEnabled ? entryPacks : undefined
        )}
      />
    </>
  );
}

/**
 * Renders the state's reservation history on the server, where its `Intl`
 * dates are formatted, and leaves the history itself out of the client view.
 */
function withRenderedReservations(
  state: Exclude<
    CustomerAccountPageState,
    { readonly kind: "unauthenticated" | "unavailable" }
  >,
  locale: Locale,
  unlimitedPasses: AccountUnlimitedPasses,
  entryPacks: Promise<AccountPasses> | undefined
): SignedInAccountState {
  const currentPassCount =
    unlimitedPasses === "unavailable"
      ? undefined
      : unlimitedPasses.filter(
          (pass) => pass.status === "active" || pass.status === "upcoming"
        ).length;
  const render = (history?: CustomerReservationHistory) => ({
    count:
      history?.kind === "available" && currentPassCount !== undefined
        ? history.groups.current.length + currentPassCount
        : undefined,
    history: (
      <ReservationHistory
        entryPacks={entryPacks}
        history={history}
        locale={locale}
        unlimitedPasses={unlimitedPasses}
      />
    ),
  });
  switch (state.kind) {
    case "linked":
    case "review-account": {
      const { history, ...rest } = state;
      return { ...rest, reservations: render(history) };
    }
    case "completion-required":
    case "support-required": {
      const { history, ...rest } = state;
      if (history) return { ...rest, reservations: render(history) };
      if (unlimitedPasses !== "unavailable" && unlimitedPasses.length === 0)
        return rest;
      return {
        ...rest,
        reservations: render({
          kind: "available",
          groups: { current: [], past: [], unavailable: [] },
        }),
      };
    }
    case "authenticated-unavailable": {
      // The holder's pass periods can load independently of the profile.
      if (unlimitedPasses === "unavailable" || unlimitedPasses.length === 0)
        return state;
      return {
        ...state,
        reservations: render(),
      };
    }
    case "deletion-pending":
      return state;
  }
}
