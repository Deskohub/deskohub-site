import type { CoworkReservationInput } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import type { CoworkWorkstationOrigin } from "@deskohub/workspace-domain/features/reservation/cowork-selection-availability";
import {
  getSearchParam,
  type SupportedSearchParams,
} from "@deskohub/workspace-domain/shared/utils/search-params";

type WorkstationSelection = Pick<CoworkReservationInput, "monitorOption">;

const workstationOriginQueryParam = "workstationOrigin";
const autoAddedOrigin: CoworkWorkstationOrigin = "auto-added";

/**
 * Whether the address says the form, not the customer, added the workstation
 * it names, so a reload or a sign-in return can still remove it. It describes
 * only the address's own workstation, not a restored or remembered one.
 */
export const isLinkedWorkstationAutoAdded = (
  searchParams: SupportedSearchParams,
  { monitorOption }: WorkstationSelection
) =>
  monitorOption !== undefined &&
  getSearchParam(searchParams, "monitorOption") === monitorOption &&
  getSearchParam(searchParams, workstationOriginQueryParam) === autoAddedOrigin;

/** The address parameter that marks a workstation the form added. */
export const writeWorkstationOrigin = (
  { monitorOption }: WorkstationSelection,
  autoAdded: boolean
) => ({
  [workstationOriginQueryParam]:
    autoAdded && monitorOption !== undefined ? autoAddedOrigin : undefined,
});
