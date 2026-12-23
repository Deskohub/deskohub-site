import type {
  AdministrationOperationType,
  AdministrationOrderType,
} from "@deskohub/workspace-admin-api";
import { formatMoney } from "./discount-output";

/**
 * Heads a provider listing: how many records came back, `+` when the listing
 * was cut short, and whether the payment provider answered.
 */
export const formatProviderListSummary = (
  label: string,
  listing: {
    readonly items: ReadonlyArray<unknown>;
    readonly providerAvailable: boolean;
    readonly truncated: boolean;
  }
) =>
  `${label}: ${listing.items.length}${listing.truncated ? "+" : ""} · provider ${listing.providerAvailable ? "available" : "unavailable"}`;

/** The reservation or pass a payment was for. */
export const formatLinkedRecord = (
  reservationId: string | null | undefined,
  passId: string | null | undefined
) => reservationId ?? (passId ? `pass ${passId}` : "No reservation");

/** What Nexi charged, else what Workspace asked for, as the website shows it. */
const getOrderAmount = ({
  link,
  passLink,
  provider,
}: AdministrationOrderType) =>
  provider?.amount && provider.currency
    ? {
        value: Number(provider.amount),
        exponent: 2,
        currency: provider.currency,
      }
    : ((link ?? passLink)?.amount ?? null);

export const formatProviderOrderRow = (order: AdministrationOrderType) =>
  [
    order.orderId,
    order.providerStatus,
    order.link?.stateLabel ?? order.passLink?.statusLabel ?? "Not linked",
    formatLinkedRecord(order.link?.reservationId, order.passLink?.passId),
    formatMoney(getOrderAmount(order)),
  ].join("\t");

export const formatProviderOperationRow = (
  operation: AdministrationOperationType
) =>
  [
    operation.operationId ?? "Unknown operation",
    operation.operationTime ?? "Unknown time",
    operation.operationType ?? "Unknown type",
    operation.operationResult ?? "Unknown result",
    operation.orderId ?? "No order",
    formatLinkedRecord(operation.linkedReservationId, operation.linkedPassId),
  ].join("\t");
