import { getAdvertisedPrices } from "./actions/get-advertised-price";
import { workspaceAvailabilityQueryOptions } from "./workspace-availability-client";

export const bookingDiscovery = {
  availability: workspaceAvailabilityQueryOptions,
  quote: getAdvertisedPrices,
};
