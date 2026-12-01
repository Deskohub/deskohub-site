import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { getCalendarActionDeadline } from "../../shared/backend/calendar-action-deadline";

/**
 * Reservation submission awaits two Google Calendar loads in sequence: the
 * sales affirmation, then the availability check's limitations, whose
 * parallel Dotypos reads are usually faster.
 */
export const getPreparePayStateDeadline = (
  deploymentEnvironment: DeploymentEnvironment
) => getCalendarActionDeadline(deploymentEnvironment, 2);
