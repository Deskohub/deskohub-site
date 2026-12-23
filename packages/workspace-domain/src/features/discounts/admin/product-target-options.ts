import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as siteMessages from "@deskohub/i18n/paraglide/messages";
import { Array as Arr, pipe } from "effect";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceProductTierTitle,
  getWorkspaceTableProductTitle,
} from "../../checkout/product-catalog.i18n";
import { getPassTierName } from "../../passes/pass-offer.i18n";
import {
  getWorkspaceProductTargetKey,
  type WorkspaceProductTarget,
  type WorkspaceProductTargetKey,
  workspaceCoworkTierProductTargets,
  workspacePassOfferTargets,
  workspaceProductTargets,
} from "../product-target";

export const getDiscountProductTargetLabel = (
  target: WorkspaceProductTarget,
  locale: Locale
): string => {
  if (target.kind === "cowork") {
    return target.tier === undefined
      ? m.discountsProductAllCoworkTiers({}, { locale })
      : m.discountsProductCoworkTierOnly(
          { product: getWorkspaceProductTierTitle(target.tier, locale) },
          { locale }
        );
  }
  if (target.kind === "entry-pack" || target.kind === "unlimited") {
    const family =
      target.kind === "entry-pack"
        ? siteMessages.passEntryPack({}, { locale })
        : siteMessages.passUnlimited({}, { locale });
    if (target.tier === undefined) return family;
    const tier = getPassTierName(target.tier, locale);
    return target.kind === "entry-pack"
      ? `${family} · ${tier} · ${siteMessages.passEntryCount({ count: target.size }, { locale })}`
      : `${family} · ${tier}`;
  }
  switch (target.kind) {
    case "meeting-room":
      return getWorkspaceMeetingRoomProductTitle(locale);
    case "office":
      return getWorkspaceOfficeProductTitle(locale);
    case "table":
      return getWorkspaceTableProductTitle(locale);
  }
};

/** Every target an operator can choose, with each cowork tier after cowork. */
export const discountProductTargetOptions = pipe(
  workspaceProductTargets,
  Arr.flatMap(
    (target): Arr.NonEmptyReadonlyArray<WorkspaceProductTarget> =>
      target.kind === "cowork"
        ? [target, ...workspaceCoworkTierProductTargets]
        : [
            target,
            ...workspacePassOfferTargets.filter(
              ({ kind }) => kind === target.kind
            ),
          ]
  ),
  Arr.map((target) => ({
    key: getWorkspaceProductTargetKey(target),
    target,
  }))
);

export const discountProductTargetKeys = Arr.map(
  discountProductTargetOptions,
  ({ key }) => key
);

/** Maps chosen option keys to targets in option order. */
export const toDiscountProductTargets = (
  keys: readonly WorkspaceProductTargetKey[]
): WorkspaceProductTarget[] =>
  discountProductTargetOptions
    .filter(({ key }) => keys.includes(key))
    .map(({ target }) => target);

export const formatDiscountProductTargets = (
  targets: readonly WorkspaceProductTarget[],
  locale: Locale
) =>
  targets
    .map((target) => getDiscountProductTargetLabel(target, locale))
    .join(", ");
