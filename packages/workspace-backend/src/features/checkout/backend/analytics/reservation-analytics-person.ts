<<<<<<<< HEAD:packages/workspace-backend/src/features/checkout/backend/analytics/reservation-analytics-person.ts
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { publishedLegalDocumentVersions } from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import {
  AnalyticsConsentLedger,
  type AnalyticsConsentUnavailable,
} from "../../../legal/backend/analytics-consent-ledger";
import type { WorkspaceReservationDetailsMalformedError } from "../../../reservation/backend/stored-reservation-details";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";

export interface IReservationAnalyticsPerson {
  /**
   * The account whose PostHog person the reservation's lifecycle events
   * join: its author, while the author's current analytics consent decision
   * is a grant, whichever privacy notice it was given under. None when the
   * author withdrew or never decided, or the reservation isn't stored.
   */
  readonly linkedAccount: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<
    Option.Option<CustomerAccountId>,
    | AnalyticsConsentUnavailable
    | EffectDrizzleQueryError
    | WorkspaceReservationDetailsMalformedError
  >;
}

/**
 * Who a reservation's lifecycle events are about in PostHog, read from the
 * stored author and the ledger, so it needs no session and holds for
 * webhooks and scheduled work too.
 */
export class ReservationAnalyticsPerson extends Context.Service<
  ReservationAnalyticsPerson,
  IReservationAnalyticsPerson
>()("@deskohub-workspace/checkout/ReservationAnalyticsPerson") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const ledger = yield* AnalyticsConsentLedger;

      return {
        linkedAccount: Effect.fn("ReservationAnalyticsPerson.linkedAccount")(
          function* (reservationId) {
            const reservation = yield* reservations.findById(reservationId);
            if (!reservation) return Option.none();

            const author = reservation.authorAccountId;
            const decision = yield* ledger.currentDecision(author);
            return Option.exists(
              decision,
              ({ decision }) => decision === "grant"
            )
              ? Option.some(author)
              : Option.none();
          }
        ),
      } satisfies IReservationAnalyticsPerson;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        AnalyticsConsentLedger.liveForPrivacyDocument(
          (locale) => publishedLegalDocumentVersions[locale]["privacy-policy"]
        )
      )
    )
  );
}
========
export {
  type IReservationAnalyticsPerson,
  ReservationAnalyticsPerson,
} from "@deskohub/workspace-backend/features/checkout/backend/analytics/reservation-analytics-person";
>>>>>>>> 5dab710c5b:apps/deskohub-workspace/features/checkout/backend/analytics/reservation-analytics-person.ts
