import { getDotyposRequestWorstCase } from "@deskohub/dotypos";
import { getGoogleCalendarRequestWorstCaseDuration } from "@deskohub/google-calendar";
import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Duration } from "effect";
import { getGoogleCalendarRequestTimeout } from "../../../../shared/google-calendar-request-timeout";
import { getNexiRequestTimeoutMilliseconds } from "../payment/nexi-request-timeout";
import { hostedPaymentOrderLookupDeadline } from "../payment/payment-session";

/** Database, pricing, and fast Dotypos work besides the slow requests. */
const checkoutSubmitOverhead = Duration.seconds(10);

/** One request for a hosted page and the lookup of its order. */
const hostedPageRequest = (deploymentEnvironment: DeploymentEnvironment) =>
  Duration.sum(
    Duration.millis(getNexiRequestTimeoutMilliseconds(deploymentEnvironment)),
    hostedPaymentOrderLookupDeadline
  );

/**
 * The pay submit covers one Dotypos request attempt (the live hold guards or
 * the reservation note), two Nexi hosted page requests, each followed by a
 * lookup of its order when it fails, and the rest of its work. The Dotypos requests it sends are retried, and
 * this budget does not cover their retries. The discount affirmation awaits
 * Google Calendar in sequence with that work, so one retried Calendar load is
 * added on top. With the default timeouts that is about 66 seconds in
 * production and 136 seconds against the Nexi sandbox.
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
    hostedPageRequest(deploymentEnvironment),
    hostedPageRequest(deploymentEnvironment),
  ].reduce(
    (deadline, requestTimeout) => Duration.sum(deadline, requestTimeout),
    checkoutSubmitOverhead
  );
