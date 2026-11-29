import {
  getWorkspaceProductTargetKey,
  type WorkspaceProductTarget,
} from "@deskohub/workspace-domain/features/discounts/product-target";

export {
  findWorkspaceProductTargetsIssue,
  getWorkspaceProductTargetKey,
  type WorkspaceProductTarget,
  type WorkspaceProductTargetKey,
  workspaceProductTargetSchema,
} from "@deskohub/workspace-domain/features/discounts/product-target";

import { Array as Arr } from "effect";
import { workspaceCoworkCurrentTiers } from "@/features/checkout/product-catalog";
import {
  entryPackOffers,
  unlimitedPassOffers,
} from "@/features/passes/pass-offer";

const entryPackFamilyTarget = { kind: "entry-pack" } as const;
const unlimitedFamilyTarget = { kind: "unlimited" } as const;

export const workspacePassOfferTargets = [
  ...entryPackOffers.map(({ product }) => product),
  ...unlimitedPassOffers.map(({ product }) => product),
];

export type WorkspaceProductFamily = WorkspaceProductTarget["kind"];

const reservationProductTargets = [
  { kind: "cowork" },
  { kind: "meeting-room" },
  { kind: "office" },
  { kind: "table" },
] as const satisfies readonly WorkspaceProductTarget[];

const reservationProductFamilies = reservationProductTargets.map(
  ({ kind }) => kind
);

export const workspaceReservationProductFamilies: readonly WorkspaceProductFamily[] =
  reservationProductFamilies;

export const isReservationProductTarget = (
  target: WorkspaceProductTarget
): target is Extract<
  WorkspaceProductTarget,
  { kind: (typeof reservationProductFamilies)[number] }
> => reservationProductFamilies.some((kind) => target.kind === kind);

/** Family targets, each covering every product of its family. */
export const workspaceProductTargets = Arr.appendAll(
  reservationProductTargets,
  [entryPackFamilyTarget, unlimitedFamilyTarget]
) satisfies readonly WorkspaceProductTarget[];

/** Cowork tier targets, each covering one saleable cowork tier. */
export const workspaceCoworkTierProductTargets =
  workspaceCoworkCurrentTiers.map((tier) => ({
    kind: "cowork" as const,
    tier,
  })) satisfies readonly WorkspaceProductTarget[];

export {
  getWorkspaceProductTargetsCovering,
  workspaceProductTargetMatches,
} from "@deskohub/workspace-domain/features/discounts/product-target";

/** Whether the targets together cover every product of the family. */
export const workspaceProductTargetsCoverFamily = (
  targets: readonly WorkspaceProductTarget[],
  family: WorkspaceProductFamily
): boolean => {
  const keys = new Set(targets.map(getWorkspaceProductTargetKey));
  return (
    keys.has(family) ||
    (family === "cowork" &&
      workspaceCoworkTierProductTargets.every((target) =>
        keys.has(getWorkspaceProductTargetKey(target))
      )) ||
    ((family === "entry-pack" || family === "unlimited") &&
      workspacePassOfferTargets
        .filter((target) => target.kind === family)
        .every((target) => keys.has(getWorkspaceProductTargetKey(target))))
  );
};
