import {
  type CustomerAccountAccessError,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import type { CustomerAccountStanding } from "./current-customer-account";

/**
 * Logs an account that couldn't be read when the call answers `answer`
 * instead of failing. The account's own refusal is no outage.
 */
export const logAccountOutage = (
  answer: string,
  failure: CustomerAccountAccessError
) =>
  isCustomerAccountRefusal(failure)
    ? Effect.void
    : logUnavailableFailure(answer, failure);

/** `logAccountOutage` for a standing the call reads as unavailable. */
export const logStandingOutage = (standing: CustomerAccountStanding) =>
  standing.kind === "unavailable"
    ? logAccountOutage("unavailable", standing.failure)
    : Effect.void;
