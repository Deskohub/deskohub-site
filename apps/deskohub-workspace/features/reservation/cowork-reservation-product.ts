import {
  normalizedBasicCoworkReservationProductSchema,
  normalizedCoworkReservationProductSchema,
  normalizedOpenSpaceCoworkReservationProductSchema,
  normalizedPlusCoworkReservationProductSchema,
  normalizedProfiCoworkReservationProductSchema,
  normalizedReservedDeskCoworkReservationProductSchema,
  type storedCoworkReservationDetailsSchema,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";

import { Match, Schema, SchemaGetter } from "effect";
import {
  getCoworkTierWorkstationAddon,
  getWorkspaceProductByTier,
  type WorkspaceCoworkProductTier,
  type WorkspaceProductMonitorOption,
  workspaceCoworkTiers,
  workspaceProductMonitorOptions,
} from "@/features/checkout/product-catalog";
import { m } from "@/features/i18n";

const coworkReservationMonitorOptionInputSchema = Schema.optional(
  Schema.Union([
    Schema.Literals(workspaceProductMonitorOptions),
    Schema.Literal(""),
  ])
);

export const coworkReservationProductInputSchema = Schema.Struct({
  entryTier: Schema.Literals(workspaceCoworkTiers),
  coffee: Schema.Boolean,
  monitorOption: coworkReservationMonitorOptionInputSchema,
});

export type { WorkspaceCoworkAvailabilityTarget } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";
export {
  getWorkspaceCoworkProductKey,
  normalizedCoworkReservationProductSchema,
  storedCoworkReservationDetailsSchema,
  workspaceCoworkProductKeySchema,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";

// A profi selection must name a monitor; decoding rejects one that does not,
// as constructing the normalized product would.
const decodeNormalizedProfiCoworkReservationProduct = Schema.decodeUnknownSync(
  normalizedProfiCoworkReservationProductSchema
);

export type CoworkReservationProductInput =
  typeof coworkReservationProductInputSchema.Type;
export type NormalizedCoworkReservationProduct =
  typeof normalizedCoworkReservationProductSchema.Type;
export type StoredCoworkReservationDetails =
  typeof storedCoworkReservationDetailsSchema.Type;

const normalizeMonitorOption = (
  monitorOption: WorkspaceProductMonitorOption | "" | undefined
) => monitorOption || undefined;

export const getAllowedMonitorOptionsForCoworkTier = (
  tier: WorkspaceCoworkProductTier
) => getWorkspaceProductByTier(tier).allowedMonitorOptions;

export const getCoworkReservationProductIssues = (
  data: CoworkReservationProductInput
): readonly Schema.FilterIssue[] => {
  const workstationAddon = getCoworkTierWorkstationAddon(data.entryTier);
  const monitorOption = normalizeMonitorOption(data.monitorOption);

  if (workstationAddon === "required" && !monitorOption) {
    return [
      {
        path: ["monitorOption"],
        issue: m.reservationValidationMonitorRequired(),
      },
    ];
  }

  if (
    workstationAddon !== "unavailable" &&
    monitorOption &&
    !getAllowedMonitorOptionsForCoworkTier(data.entryTier).some(
      (allowed) => allowed === monitorOption
    )
  ) {
    return [
      {
        path: ["monitorOption"],
        issue: m.reservationValidationMonitorUnavailable(),
      },
    ];
  }

  if (workstationAddon === "unavailable" && monitorOption) {
    return [
      {
        path: ["monitorOption"],
        issue: m.reservationValidationMonitorUnavailable(),
      },
    ];
  }

  return [];
};

export const normalizeCoworkReservationProduct = (
  data: CoworkReservationProductInput
): NormalizedCoworkReservationProduct =>
  Match.value(data.entryTier).pipe(
    Match.when("open-space", () =>
      normalizedOpenSpaceCoworkReservationProductSchema.make({
        entryTier: "open-space",
        coffee: data.coffee,
      })
    ),
    Match.when("reserved-desk", () =>
      normalizedReservedDeskCoworkReservationProductSchema.make({
        entryTier: "reserved-desk",
        coffee: true,
        monitorOption: normalizeMonitorOption(data.monitorOption),
      })
    ),
    // Historical tiers keep their original normalization for total decodability.
    Match.when("basic", () =>
      normalizedBasicCoworkReservationProductSchema.make({
        entryTier: "basic",
        coffee: data.coffee,
      })
    ),
    Match.when("plus", () =>
      normalizedPlusCoworkReservationProductSchema.make({
        entryTier: "plus",
        coffee: true,
      })
    ),
    Match.when("profi", () =>
      decodeNormalizedProfiCoworkReservationProduct({
        entryTier: "profi",
        coffee: true,
        monitorOption: normalizeMonitorOption(data.monitorOption),
      })
    ),
    Match.exhaustive
  );

export {
  getStoredCoworkReservationDetails,
  withCoworkProductFields,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";

const decodeCoworkReservationProductInput = Schema.decodeUnknownSync(
  coworkReservationProductInputSchema
);

export const coworkReservationProductSchema =
  coworkReservationProductInputSchema
    .check(Schema.makeFilter(getCoworkReservationProductIssues))
    .pipe(
      Schema.decodeTo(normalizedCoworkReservationProductSchema, {
        decode: SchemaGetter.transform(normalizeCoworkReservationProduct),
        encode: SchemaGetter.transform(decodeCoworkReservationProductInput),
      })
    )
    .annotate({
      identifier: "CoworkReservationProduct",
      description:
        "Cowork product selection validated and normalized by entry tier.",
    });

export type { WorkspaceCoworkProductTier, WorkspaceProductMonitorOption };
