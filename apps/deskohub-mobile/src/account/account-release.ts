import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useFeatureFlagEnabled } from "../analytics/feature-flags";
import { unneededReadAtom } from "../booking/family/booking-family-atoms";
import { useAppLocale } from "../i18n/locale-context";
import {
  heldPassesAtom,
  passCatalogAtom,
  unlimitedAutoRenewalsAtom,
} from "../passes/pass-reads";
import type { AccountRelease } from "./account-gating";
import { paymentMethodsFeatureFlag } from "./account-root-model";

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
    paymentMethods: useFeatureFlagEnabled(paymentMethodsFeatureFlag, false),
  };
};
