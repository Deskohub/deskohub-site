import type { DotyposCustomerId } from "@deskohub/dotypos";
import type {
  AdministrationCustomerActivity,
  AdministrationCustomerProfile,
} from "@deskohub/workspace-admin-api";
import { Context, Data, type Effect } from "effect";

export class CustomerValueUnauthorized extends Data.TaggedError(
  "CustomerValueUnauthorized"
) {}

export class CustomerValueMissing extends Data.TaggedError(
  "CustomerValueMissing"
)<{ readonly reason: "customer-not-found" | "field-absent" }> {}

// Source failures can contain customer payloads. Keep only the outcome at this boundary.
export class CustomerValueUnavailable extends Data.TaggedError(
  "CustomerValueUnavailable"
)<{ readonly source: "authorization" | "profile" | "activity" }> {}

export class CustomerValueRejected extends Data.TaggedError(
  "CustomerValueRejected"
)<{
  readonly reason:
    | "source-rejected"
    | "invalid-data"
    | "incompatible-shape"
    | "incompatible-sort";
}> {}

export type CustomerValueSourceFailure =
  | CustomerValueUnauthorized
  | CustomerValueMissing
  | CustomerValueUnavailable
  | CustomerValueRejected;

/** Whose details to read, and the language to name products and statuses in. */
export type CustomerValueRead = {
  readonly customerId: DotyposCustomerId;
  readonly locale: string;
};

export interface ICustomerValueSource {
  readonly profile: (
    input: CustomerValueRead
  ) => Effect.Effect<AdministrationCustomerProfile, CustomerValueSourceFailure>;
  /** History is the administration's bounded window; its truncation flags remain in the result. */
  readonly activity: (
    input: CustomerValueRead
  ) => Effect.Effect<
    AdministrationCustomerActivity,
    CustomerValueSourceFailure
  >;
}

/**
 * Reads one customer's profile and activity for email values. Adapters decide
 * authorization: an administrator-facing adapter checks the request actor, and
 * a delivery adapter serves preparation an administrator already authorized.
 */
export class CustomerValueSource extends Context.Service<
  CustomerValueSource,
  ICustomerValueSource
>()("@deskohub-workspace/emails/CustomerValueSource") {}
