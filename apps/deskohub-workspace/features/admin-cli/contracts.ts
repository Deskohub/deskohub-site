import { CliClientName, CliSessionId } from "@deskohub/workspace-admin-api";
import {
  cliSessionLifetimeAmountSchema,
  cliSessionLifetimeUnitSchema,
} from "@deskohub/workspace-rpc/cli-session-lifetime";
import { Schema } from "effect";

export {
  type CliSessionLifetime,
  cliSessionLifetimeAmountLimits,
  cliSessionLifetimeSchema,
  cliSessionLifetimeUnitSchema,
  cliSessionLifetimeUnits,
} from "@deskohub/workspace-rpc/cli-session-lifetime";

export const renameCliSessionSchema = Schema.Struct({
  sessionId: CliSessionId,
  clientName: CliClientName,
});

export const renameCliSessionStandardSchema = Schema.toStandardSchemaV1(
  renameCliSessionSchema,
  {
    parseOptions: {
      errors: "all",
      onExcessProperty: "error",
    },
  }
);

/** The duration amount as typed into the approval form. */
export const cliSessionLifetimeAmountFieldSchema = Schema.FiniteFromString.pipe(
  Schema.decodeTo(cliSessionLifetimeAmountSchema)
);

/** The duration fields as submitted by the approval form. */
export const cliSessionDurationFieldsSchema = Schema.Struct({
  amount: cliSessionLifetimeAmountFieldSchema,
  unit: cliSessionLifetimeUnitSchema,
});
