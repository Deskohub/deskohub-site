import { Schema } from "effect";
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
