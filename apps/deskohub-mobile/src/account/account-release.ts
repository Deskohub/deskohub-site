import { useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { unneededReadAtom } from "../booking/family/booking-family-atoms";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { savedCardsAtom } from "../customer-api/saved-cards";
import { useAppLocale } from "../i18n/locale-context";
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

export const useAccountRelease = (): AccountRelease => {
  const locale = useAppLocale();
  const catalog = useAtomValue(passCatalogAtom);
  const passesReleased = AsyncResult.isSuccess(catalog);
  const renewals = useAtomValue(unlimitedAutoRenewalsAtom(locale));
  const hasRenewals =
    AsyncResult.isSuccess(renewals) && renewals.value.renewals.length > 0;
  const passes = useAtomValue(
    passesReleased ? heldPassesAtom(locale) : unneededReadAtom
  );
  const activeCount = AsyncResult.isSuccess(passes)
    ? passes.value.held.filter(({ status }) => status === "active").length
    : undefined;
  return {
    ...((passesReleased || hasRenewals) && { passes: { activeCount } }),
    paymentMethods: useAtomValue(savedPaymentMethodsEnabledAtom),
  };
};
