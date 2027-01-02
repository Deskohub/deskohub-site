import "server-only";

import { Effect, Layer } from "effect";
import { unstable_rethrow } from "next/navigation";
import { cache } from "react";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import type { DiscountGroupOption } from "../audience-filter-summary";
import {
  loadAudienceDiscountGroups,
  readAudienceDiscountGroupsFromBackend,
} from "../campaign-operations-transport.server";
import { runCampaignAdministrationPage } from "../installed-campaigns.server";

const formatDiscountGroupOptions = (
  groups: readonly { readonly id: string; readonly name: string | null }[],
  locale: Locale
): readonly DiscountGroupOption[] =>
  groups
    .map(({ id, name }) => ({
      id,
      name:
        name ??
        m.emailCampaignsAudienceDiscountGroupUnnamed({ id }, { locale }),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name, locale));

const isAuthOrTransportFailure = (cause: { readonly _tag: string }) =>
  cause._tag === "AdministratorUnauthorizedError" ||
  cause._tag === "CallerUnauthenticated" ||
  cause._tag === "CallerForbidden" ||
  cause._tag === "PreviewBackendUnavailable" ||
  cause._tag === "BackendUnavailable";

/**
 * The Dotypos discount groups an audience can filter by, by name. Undefined
 * when Dotypos can't be reached: the builder then takes a raw group ID and
 * summaries show IDs. Auth, stale-session, and malformed transport failures
 * propagate instead of degrading.
 */
export const loadDiscountGroupOptions = cache(
  (): Promise<readonly DiscountGroupOption[] | undefined> =>
    runCampaignAdministrationPage(
      "email-campaigns.admin.load-discount-groups",
      Effect.gen(function* () {
        const locale = yield* Effect.promise(() => getRequestLocale());
        const groups = yield* loadAudienceDiscountGroups(locale);
        return formatDiscountGroupOptions(groups, locale);
      }).pipe(
        Effect.catchIf(
          (cause) => !isAuthOrTransportFailure(cause),
          (cause) => {
            unstable_rethrow(cause);
            return Effect.logWarning("Dotypos discount groups unavailable", {
              cause,
            }).pipe(Effect.as(undefined));
          }
        )
      ),
      Layer.empty,
      (client, locale) =>
        readAudienceDiscountGroupsFromBackend(client).pipe(
          Effect.map((groups) => formatDiscountGroupOptions(groups, locale)),
          Effect.catchTag("AdminCampaignsUnavailable", (cause) =>
            Effect.logWarning("Dotypos discount groups unavailable", {
              cause,
            }).pipe(Effect.as(undefined))
          )
        )
    )
);
