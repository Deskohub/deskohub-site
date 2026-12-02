import {
  getShareableSelectionPath,
  type ReservationSelection,
} from "@deskohub/workspace-domain/features/reservation/selection-path";
import { Effect } from "effect";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";

/**
 * An absolute reservation page link on the deployment the host settings
 * describe, without a locale prefix, for links customers receive outside the
 * app. The selection cannot carry contact details.
 */
export const getShareableReservationUrl = (selection: ReservationSelection) =>
  workspaceCallbackOriginConfig.pipe(
    Effect.map((origin) =>
      new URL(getShareableSelectionPath(selection), origin).toString()
    )
  );
