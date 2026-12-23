import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { unneededReadAtom } from "../booking/family/booking-family-atoms";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { savedCardsAtom } from "../customer-api/saved-cards";
import { useAppLocale } from "../i18n/locale-context";
import { passFeatureClosed } from "../passes/pass-read-state";
import {
  heldPassesAtom,
  passCatalogAtom,
  unlimitedAutoRenewalsAtom,
} from "../passes/pass-reads";
import type { AccountRelease } from "./account-gating";

const savedPaymentMethodsEnabledAtom = Atom.make((get) => {
  const account = Option.getOrUndefined(AsyncResult.value(get(accountAtom)));
  if (account?.kind !== "linked") return false;

  const cards = Option.getOrUndefined(AsyncResult.value(get(savedCardsAtom)));
  return cards?.enabled ?? false;
});

// Only the server's answer that passes are off hides them; a read that failed
// otherwise says nothing about the release.
const useAccountHeldPassesAtom = () => {
  const locale = useAppLocale();
  const catalog = useAtomValue(passCatalogAtom);
  const readable =
    !AsyncResult.isInitial(catalog) && !passFeatureClosed(catalog);
  return readable ? heldPassesAtom(locale) : undefined;
};

export const useAccountRelease = (): AccountRelease => {
  const locale = useAppLocale();
  const heldPasses = useAccountHeldPassesAtom();
  const passes = useAtomValue(heldPasses ?? unneededReadAtom);
  const passesReleased = heldPasses !== undefined && !passFeatureClosed(passes);
  const renewals = useAtomValue(unlimitedAutoRenewalsAtom(locale));
  const hasRenewals =
    AsyncResult.isSuccess(renewals) && renewals.value.renewals.length > 0;
  const activeCount = AsyncResult.isSuccess(passes)
    ? passes.value.held.filter(({ status }) => status === "active").length
    : undefined;
  return {
    ...((passesReleased || hasRenewals) && { passes: { activeCount } }),
    paymentMethods: useAtomValue(savedPaymentMethodsEnabledAtom),
  };
};

/** Reads again what decides whether the passes show, and their count. */
export const useRefreshAccountPasses = () => {
  const locale = useAppLocale();
  const refreshCatalog = useAtomRefresh(passCatalogAtom);
  const refreshHeldPasses = useAtomRefresh(
    useAccountHeldPassesAtom() ?? unneededReadAtom
  );
  const refreshRenewals = useAtomRefresh(unlimitedAutoRenewalsAtom(locale));
  return () => {
    refreshCatalog();
    refreshHeldPasses();
    refreshRenewals();
  };
};
