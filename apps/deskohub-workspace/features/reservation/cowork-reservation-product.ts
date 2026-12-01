export type {
  WorkspaceCoworkProductTier,
  WorkspaceProductMonitorOption,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
export {
  coworkReservationProductInputSchema,
  coworkReservationProductSchema,
  getAllowedMonitorOptionsForCoworkTier,
  getCoworkReservationProductIssues,
  getStoredCoworkReservationDetails,
  getWorkspaceCoworkProductKey,
  normalizeCoworkReservationProduct,
  normalizedCoworkReservationProductSchema,
  type StoredCoworkReservationDetails,
  storedCoworkReservationDetailsSchema,
  type WorkspaceCoworkAvailabilityTarget,
  withCoworkProductFields,
  workspaceCoworkProductKeySchema,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";
