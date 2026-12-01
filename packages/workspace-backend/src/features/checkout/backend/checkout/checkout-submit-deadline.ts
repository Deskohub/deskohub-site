import { getDotyposRequestWorstCase } from "@deskohub/dotypos";
import { getGoogleCalendarRequestWorstCaseDuration } from "@deskohub/google-calendar";
import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Duration } from "effect";
import { getGoogleCalendarRequestTimeout } from "../../../../shared/google-calendar-request-timeout";
import { getNexiRequestTimeoutMilliseconds } from "../payment/nexi-request-timeout";

/** Database, pricing, and fast Dotypos work besides the slow requests. */
const checkoutSubmitOverhead = Duration.seconds(10);

/**
 * The pay submit covers one Dotypos request attempt (the live hold guards or
 * the reservation note) and one Nexi hosted page request, which runs once,
 * plus the rest of its work. The Dotypos requests it sends are retried, and
 * this budget does not cover their retries. The discount affirmation awaits
 * Google Calendar in sequence with that work, so one retried Calendar load is
 * added on top. With the default timeouts that is about 55 seconds in
 * production and 100 seconds against the Nexi sandbox.
 */
export const getCheckoutSubmitDeadline = (
  deploymentEnvironment: DeploymentEnvironment,
  dotyposApiTimeoutMilliseconds: number
) =>
  [
    getGoogleCalendarRequestWorstCaseDuration(
      getGoogleCalendarRequestTimeout(deploymentEnvironment)
    ),
    getDotyposRequestWorstCase(dotyposApiTimeoutMilliseconds).once,
    Duration.millis(getNexiRequestTimeoutMilliseconds(deploymentEnvironment)),
  ].reduce(
    (deadline, requestTimeout) => Duration.sum(deadline, requestTimeout),
    checkoutSubmitOverhead
  );
