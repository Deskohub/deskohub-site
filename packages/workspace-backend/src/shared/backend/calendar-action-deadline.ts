import { getGoogleCalendarRequestWorstCaseDuration } from "@deskohub/google-calendar";
import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Duration } from "effect";
import { getGoogleCalendarRequestTimeout } from "../google-calendar-request-timeout";
import { workspaceActionDeadline } from "./workspace-action-deadline";

/**
 * The ordinary action deadline plus `sequentialCalendarLoads` retried Google
 * Calendar loads, for an action that awaits Calendar in sequence with its
 * other work. A Calendar load parallel with other work still counts unless
 * that work is reliably slower. The added budget lets each Calendar retry
 * succeed; like the ordinary deadline, it does not cover every other provider
 * being slow at once.
 */
export const getCalendarActionDeadline = (
  deploymentEnvironment: DeploymentEnvironment,
  sequentialCalendarLoads: number
) =>
  Duration.sum(
    workspaceActionDeadline,
    Duration.times(
      getGoogleCalendarRequestWorstCaseDuration(
        getGoogleCalendarRequestTimeout(deploymentEnvironment)
      ),
      sequentialCalendarLoads
    )
  );
