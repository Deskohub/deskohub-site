import type { DotyposCustomer, DotyposCustomerId } from "@deskohub/dotypos";
import { Data, type Option } from "effect";
import type { ReservationVisit } from "../../reservation/backend/reservation-visits.service";

export {
  type AudienceEvaluationContext,
  audienceEvaluationAt,
} from "@deskohub/workspace-domain/features/email-campaigns/audience-evaluation-context";

/**
 * Which customers an evaluation resolves facts for: everyone Workspace
 * knows, or only these customers (an automation's entry gate or run
 * condition). Facts of a scoped customer are the same either way.
 */
export type AudienceScope = Data.TaggedEnum<{
  All: Record<never, never>;
  Customers: { readonly ids: readonly DotyposCustomerId[] };
}>;

export const AudienceScope = Data.taggedEnum<AudienceScope>();

/** The customers a scoped query is limited to; none for everyone. */
export const scopedCustomers = (
  scope: AudienceScope
): readonly DotyposCustomerId[] | undefined =>
  AudienceScope.$match(scope, {
    All: () => undefined,
    Customers: ({ ids }) => ids,
  });

/**
 * Where an evaluation reads Dotypos facts. `Live` reads them as one-off sends
 * and their previews always have. `Fetched` holds what one automation unit
 * fetched for its customers: their Workspace-booked visits and their
 * profiles, each `None` when the unit's filters didn't need it. It lives in
 * memory for one invocation and is never written. A customer missing from
 * `profiles` is one Dotypos didn't return.
 */
export type AudienceFactSource = Data.TaggedEnum<{
  Live: Record<never, never>;
  Fetched: {
    readonly visits: Option.Option<
      ReadonlyMap<DotyposCustomerId, readonly ReservationVisit[]>
    >;
    readonly profiles: Option.Option<
      ReadonlyMap<DotyposCustomerId, DotyposCustomer>
    >;
  };
}>;

export const AudienceFactSource = Data.taggedEnum<AudienceFactSource>();
