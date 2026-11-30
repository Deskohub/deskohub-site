import { Schema } from "effect";

export const cliSessionLifetimeUnits = [
  "hours",
  "days",
  "weeks",
  "months",
  "years",
] as const;

export const cliSessionLifetimeAmountLimits = {
  minimum: 1,
  maximum: 999,
} as const;

export const cliSessionLifetimeAmountSchema = Schema.Int.check(
  Schema.isBetween(cliSessionLifetimeAmountLimits)
);

export const cliSessionLifetimeUnitSchema = Schema.Literals(
  cliSessionLifetimeUnits
);

/**
 * How long an approved CLI session stays valid. Calendar units are applied in
 * the site time zone, so a month or year follows the local calendar.
 */
export const cliSessionLifetimeSchema = Schema.TaggedUnion({
  Never: {},
  Duration: {
    amount: cliSessionLifetimeAmountSchema,
    unit: cliSessionLifetimeUnitSchema,
  },
});

export type CliSessionLifetime = typeof cliSessionLifetimeSchema.Type;
