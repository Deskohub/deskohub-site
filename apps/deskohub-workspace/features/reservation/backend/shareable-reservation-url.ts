import {
  getShareableSelectionPath,
  type ReservationSelection,
} from "@deskohub/workspace-domain/features/reservation/selection-path";
import { Effect } from "effect";
import { getWorkspaceRuntimeCallbackOrigin } from "@/shared/backend/config/workspace-url.config";

/**
 * An absolute reservation page link on the running deployment, without a
 * locale prefix, for links customers receive outside the app. The selection
 * cannot carry contact details.
 */
export const getShareableReservationUrl = (selection: ReservationSelection) =>
  getWorkspaceRuntimeCallbackOrigin.pipe(
    Effect.map((origin) =>
      new URL(getShareableSelectionPath(selection), origin).toString()
    )
  );
