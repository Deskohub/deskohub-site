import {
  readAccountEntryPackHoldings,
  readAccountUnlimitedPassHoldings,
} from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import { Effect, type Layer } from "effect";
import type { Locale } from "@/features/i18n";
import { formatAccountPasses } from "./account-passes.server";
import {
  type AccountUnlimitedPasses,
  formatAccountUnlimitedPass,
} from "./account-unlimited-passes.server";
import { CustomerProfileService } from "./backend/customer-profile.service";

/** The account's entry packs as the website shows them, read in this process. */
export const loadAccountPasses = (
  locale: Locale,
  profileLayer: Layer.Layer<
    CustomerProfileService,
    unknown
  > = CustomerProfileService.Live
) =>
  readAccountEntryPackHoldings(profileLayer).pipe(
    Effect.map((holdings) => formatAccountPasses(holdings, locale))
  );

/** The account's Unlimited passes as the website shows them, read in this process. */
export const loadAccountUnlimitedPasses = (locale: Locale) =>
  readAccountUnlimitedPassHoldings().pipe(
    Effect.map(
      (passes): AccountUnlimitedPasses =>
        passes === "unavailable"
          ? passes
          : passes.map((pass) => formatAccountUnlimitedPass(pass, locale))
    )
  );
