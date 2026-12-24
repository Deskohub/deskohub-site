import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import type { ImperativeRouter } from "expo-router";

/**
 * What `router.push` takes to open the booking's withdrawal. A second tap
 * brings back the same screen instead of another. The option names the
 * booking: without it the router takes any open reservation screen, such as
 * another booking's PIN, for this one and puts it behind the withdrawal.
 */
export const withdrawalRoute = (orderId: CustomerReservationOrderId) =>
  [
    { pathname: "/reservations/[orderId]/withdraw", params: { orderId } },
    { dangerouslySingular: (name, params) => `${name}:${params.orderId}` },
  ] as const satisfies Parameters<ImperativeRouter["push"]>;
