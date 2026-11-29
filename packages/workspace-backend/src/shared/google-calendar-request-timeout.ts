import { Duration } from "effect";

/** Budget for one Calendar attempt, before the provider retries once. */
export const getGoogleCalendarRequestTimeout = (deploymentStage: string) =>
  Duration.seconds(deploymentStage === "production" ? 5 : 15);
