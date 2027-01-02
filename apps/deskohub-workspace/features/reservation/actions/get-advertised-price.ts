"use server";

import { advertisedPriceRequestsSchema } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { Schema } from "effect";
import { loadLiveAdvertisedPrices } from "@/features/reservation/backend/advertised-prices.server";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

const getAdvertisedPricesAction = defineWorkspaceAction(
  {
    operation: "checkout.advertised-prices.load",
    schema: Schema.toStandardSchemaV1(advertisedPriceRequestsSchema, {
      parseOptions: { onExcessProperty: "error" },
    }),
  },
  loadLiveAdvertisedPrices
);

export const getAdvertisedPrices: typeof getAdvertisedPricesAction = async (
  ...args: Parameters<typeof getAdvertisedPricesAction>
) => {
  "use server";
  return await getAdvertisedPricesAction(...args);
};
