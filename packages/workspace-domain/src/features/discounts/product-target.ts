import { Match, Schema } from "effect";
import { workspaceCoworkCurrentTiers } from "../checkout/product-catalog";
import type { WorkspaceProductIdentity } from "../checkout/product-identity";
import {
  entryPackProductSchema,
  getPassProductKey,
  unlimitedPassProductSchema,
} from "../passes/pass-offer";
import { workspaceCoworkProductTargetSchema } from "../reservation/cowork-reservation-product";
import { workspaceMeetingRoomProductTargetSchema } from "../reservation/meeting-room-reservation";
import { workspaceOfficeProductTargetSchema } from "../reservation/office-reservation";
import { workspaceTableProductTargetSchema } from "../reservation/table-reservation-product";

export const workspaceProductTargetSchema = Schema.Union([
  workspaceCoworkProductTargetSchema,
  workspaceMeetingRoomProductTargetSchema,
  workspaceOfficeProductTargetSchema,
  workspaceTableProductTargetSchema,
  entryPackProductSchema,
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: Schema.optionalKey(Schema.Never),
    size: Schema.optionalKey(Schema.Never),
  }),
  unlimitedPassProductSchema,
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    tier: Schema.optionalKey(Schema.Never),
  }),
]);

export type WorkspaceProductTarget = typeof workspaceProductTargetSchema.Type;

export type WorkspaceProductTargetKey =
  | WorkspaceProductTarget["kind"]
  | `cowork:${NonNullable<Extract<WorkspaceProductTarget, { readonly kind: "cowork" }>["tier"]>}`
  | ReturnType<typeof getPassProductKey>;

export const getWorkspaceProductTargetKey = (
  target: WorkspaceProductTarget
): WorkspaceProductTargetKey => {
  if (target.kind === "cowork" && target.tier !== undefined) {
    return `cowork:${target.tier}`;
  }
  if (
    (target.kind === "entry-pack" || target.kind === "unlimited") &&
    target.tier !== undefined
  ) {
    return getPassProductKey(target);
  }
  return target.kind;
};

/**
 * Describes why a discount's targets are incoherent: a repeated target, or a
 * family target alongside one of its tier targets.
 */
export const findWorkspaceProductTargetsIssue = (
  targets: readonly WorkspaceProductTarget[]
): string | undefined => {
  const keys = targets.map(getWorkspaceProductTargetKey);
  if (new Set(keys).size !== keys.length) {
    return "product targets must be unique";
  }
  for (const target of targets) {
    if (
      keys.includes(target.kind) &&
      getWorkspaceProductTargetKey(target) !== target.kind
    ) {
      return target.kind === "cowork"
        ? "a cowork target covering every tier cannot be combined with cowork tier targets"
        : "a pass family target cannot be combined with its offer targets";
    }
  }
  return undefined;
};

/**
 * Every target value that covers the product: its family target and, for a
 * saleable cowork tier, that tier's target.
 */
export const getWorkspaceProductTargetsCovering = (
  product: WorkspaceProductIdentity
): readonly [WorkspaceProductTarget, ...WorkspaceProductTarget[]] =>
  Match.value(product).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ tier }) => {
        const family = workspaceCoworkProductTargetSchema.make({
          kind: "cowork",
        });
        const tierTarget = workspaceCoworkCurrentTiers.find(
          (current) => current === tier
        );
        return tierTarget
          ? ([
              family,
              workspaceCoworkProductTargetSchema.make({
                kind: "cowork",
                tier: tierTarget,
              }),
            ] as const)
          : ([family] as const);
      },
      "meeting-room": () =>
        [
          workspaceMeetingRoomProductTargetSchema.make({
            kind: "meeting-room",
          }),
        ] as const,
      office: () =>
        [workspaceOfficeProductTargetSchema.make({ kind: "office" })] as const,
      table: () =>
        [workspaceTableProductTargetSchema.make({ kind: "table" })] as const,
      "entry-pack": (product) => [{ kind: "entry-pack" }, product] as const,
      unlimited: (product) => [{ kind: "unlimited" }, product] as const,
    })
  );

export const workspaceProductTargetMatches = (
  target: WorkspaceProductTarget,
  product: WorkspaceProductIdentity
): boolean =>
  getWorkspaceProductTargetsCovering(product).some(
    (covering) =>
      getWorkspaceProductTargetKey(covering) ===
      getWorkspaceProductTargetKey(target)
  );
