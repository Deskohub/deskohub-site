"use client";

import type {
  CoworkReservationData,
  CoworkReservationInput,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { useEffect } from "react";
import { type UseFormReturn, useWatch } from "react-hook-form";
import {
  getCoworkTierCoffeeAddon,
  getCoworkTierWorkstationAddon,
} from "@/features/checkout/product-catalog";
import {
  getCoworkWorkstationNormalization,
  getCoworkWorkstationOrigin,
} from "@/features/reservation/cowork-selection-availability";

type CoworkAddonSelection = Pick<
  CoworkReservationInput,
  "date" | "entryTier" | "monitorOption" | "stay"
>;

/**
 * The form's record of whether it added the current workstation itself.
 * Customer choices and tier changes reset it, and it is never submitted.
 */
export type CoworkWorkstationOriginValues = {
  workstationAutoAdded?: boolean;
};

/**
 * Whether the form still holds the watched selection, so a normalization
 * never acts on values the customer has already changed.
 */
const isSelectionCurrent = (
  values: CoworkAddonSelection,
  selection: CoworkAddonSelection
) =>
  values.entryTier === selection.entryTier &&
  values.date === selection.date &&
  values.stay === selection.stay &&
  values.monitorOption === selection.monitorOption;

/**
 * The coffee the customer chose. A tier that includes coffee names it in links
 * and bookings too, where it isn't a choice to carry to another tier.
 */
export const getChosenCoffee = ({
  coffee,
  entryTier,
}: Pick<CoworkReservationInput, "coffee" | "entryTier">) =>
  coffee && getCoworkTierCoffeeAddon(entryTier) === "optional";

/**
 * Keeps the cowork form's workstation valid for the selected tier and day:
 * drops it where the tier doesn't offer one, and adds, replaces, or removes a Reserved Desk workstation as the
 * day's requirement changes. Coffee stays as the customer chose it; a tier
 * that includes it adds it to the order, never to the form.
 */
export const useCoworkAddonNormalization = ({
  form,
  selection,
  workstation: {
    isSelectedMonitorUnavailable,
    normalizable,
    requiredMonitorOption,
  },
  workstationOnlyWhenRequired = false,
  workstationIncluded = false,
}: {
  readonly form: UseFormReturn<
    CoworkReservationInput & CoworkWorkstationOriginValues,
    unknown,
    CoworkReservationData
  >;
  readonly selection: CoworkAddonSelection;
  readonly workstation: Parameters<typeof getCoworkWorkstationNormalization>[0];
  readonly workstationOnlyWhenRequired?: boolean;
  readonly workstationIncluded?: boolean;
}) => {
  const { date, entryTier, monitorOption, stay } = selection;
  const isCoffeeOptional = getCoworkTierCoffeeAddon(entryTier) === "optional";
  const isWorkstationOptional =
    getCoworkTierWorkstationAddon(entryTier) === "optional";
  const workstationAutoAdded = useWatch({
    control: form.control,
    name: "workstationAutoAdded",
  });

  useEffect(() => {
    if (isWorkstationOptional) {
      const values = form.getValues();
      if (
        !isSelectionCurrent(values, { date, entryTier, monitorOption, stay })
      ) {
        return;
      }

      const normalized = getCoworkWorkstationNormalization(
        { isSelectedMonitorUnavailable, normalizable, requiredMonitorOption },
        {
          monitorOption,
          origin: getCoworkWorkstationOrigin({
            autoAdded:
              !workstationIncluded &&
              (workstationOnlyWhenRequired ||
                values.workstationAutoAdded === true),
            monitorOption,
          }),
        }
      );
      if (!normalized) return;

      form.setValue("workstationAutoAdded", normalized.origin === "auto-added");
      form.setValue("monitorOption", normalized.monitorOption, {
        shouldValidate: true,
      });
      return;
    }

    form.setValue("workstationAutoAdded", false);
    form.setValue("monitorOption", undefined, { shouldValidate: true });
  }, [
    date,
    entryTier,
    form,
    isSelectedMonitorUnavailable,
    isWorkstationOptional,
    monitorOption,
    normalizable,
    requiredMonitorOption,
    stay,
    workstationOnlyWhenRequired,
    workstationIncluded,
  ]);

  return {
    isCoffeeOptional,
    isWorkstationOptional,
    workstationAutoAdded: workstationAutoAdded === true,
    onManualWorkstationSelection: () => {
      form.setValue("workstationAutoAdded", false);
    },
    /** Drops the workstation where the newly chosen tier doesn't offer one. */
    onTierChange: (tier: CoworkReservationInput["entryTier"]) => {
      if (getCoworkTierWorkstationAddon(tier) !== "optional") {
        form.setValue("workstationAutoAdded", false);
        form.setValue("monitorOption", undefined);
      }
    },
  };
};
