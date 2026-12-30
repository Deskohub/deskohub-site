import { getCustomerDisplayName } from "@deskohub/dotypos";
import {
  EmailConfigTag,
  EmailServiceError,
} from "@deskohub/email/backend/service";
import {
  isSupportedLocale as isLocale,
  type SupportedLocale as Locale,
} from "@deskohub/i18n/locale-registry";
import type { ReservationInviteeId } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-invitee";
import type { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import { Context, Data, Effect, Layer, Match, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import type {
  ReservationInviteeNoticeKind,
  RestoredInviteeAccess,
} from "../../../db/schema/reservation-invitee-notices";
import type { ReservationEmailPeople } from "../../../emails/_components/reservation-email-details";
import type { ReservationInviteeEmailReservation } from "../../../emails/_components/reservation-invitee-email-details";
import {
  ReservationInvitationEmail,
  reservationInvitationEmailSubject,
} from "../../../emails/reservation-invitation";
import {
  ReservationInviteeCancellationEmail,
  reservationInviteeCancellationEmailSubject,
} from "../../../emails/reservation-invitee-cancellation";
import {
  ReservationInviteeRestorationEmail,
  reservationInviteeRestorationEmailSubject,
} from "../../../emails/reservation-invitee-restoration";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { workspaceEmailRecipient } from "../../../shared/backend/email/workspace-email-recipients";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import { getReservationInvitationPath } from "../../reservation/backend/protected-reservation-path";
import {
  createReservationInvitationToken,
  type ReservationInvitationInvalid,
} from "../../reservation/backend/reservation-invitation-capability";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "../../reservation/backend/workspace-reservation.repository";
import type { WorkspaceReservationDetails } from "../../reservation/backend/workspace-reservation.service";
import type { InviteeNoticeEmail } from "./reservation-invitee-notice-transport";
import {
  type BookedReservationPeople,
  getBookedPeopleQuery,
  type ReservationInvitee,
  ReservationInvitees,
} from "./reservation-invitees.service";

/** Why a booker's resend wasn't sent. */
export type InvitationResendRefusal =
  | { readonly reason: "not-found" }
  | { readonly reason: "not-confirmed" }
  | { readonly reason: "cooldown"; readonly retryAt: Temporal.Instant };

export class InvitationResendRefused extends Data.TaggedError(
  "InvitationResendRefused"
)<{ readonly refusal: InvitationResendRefusal }> {}

export interface IReservationInvitations {
  /**
   * Who is coming, as the booker's confirmation lists them; none for an
   * order booked without a people list.
   */
  readonly bookerPeople: (
    reservation: WorkspaceReservationDetails
  ) => Effect.Effect<Option.Option<ReservationEmailPeople>>;
  readonly renderNotice: (input: {
    readonly reservation: WorkspaceReservationDetails;
    readonly invitee: ReservationInvitee & { readonly email: InviteeEmail };
    readonly kind: ReservationInviteeNoticeKind;
    readonly noticeId: string;
    readonly restoredAccess?: RestoredInviteeAccess;
  }) => Effect.Effect<
    InviteeNoticeEmail,
    EmailServiceError | ReservationInvitationInvalid
  >;
}

const invitationSource = "workspace-reservation-invitation";

const getEmailLocale = (locale: string): Locale =>
  isLocale(locale) ? locale : "cs-CZ";

/** The booker's public display name in the invitation. */
const getBookerName = (reservation: WorkspaceReservationDetails) =>
  getCustomerDisplayName(reservation.customer) || "Deskohub Workspace";

export class ReservationInvitations extends Context.Service<
  ReservationInvitations,
  IReservationInvitations
>()("@deskohub-workspace/ReservationInvitations") {
  static Default = Layer.effect(
    ReservationInvitations,
    Effect.gen(function* () {
      const emailConfig = yield* EmailConfigTag;
      const invitees = yield* ReservationInvitees;
      const reservations = yield* WorkspaceReservationRepository;
      const deploymentEnvironment = yield* deploymentStageConfig.pipe(
        Effect.orDie
      );

      /** The stored order and who is coming to it, if it has a people list. */
      const loadBooked = (reservation: WorkspaceReservationDetails) =>
        reservations.findById(reservation.id).pipe(
          Effect.mapError(
            (cause) =>
              new EmailServiceError(
                "Workspace reservation could not be read for its invitees.",
                cause
              )
          ),
          Effect.flatMap((stored) =>
            stored === null || stored.reservationContactAttends === null
              ? Effect.succeed(
                  Option.none<{
                    readonly stored: WorkspaceReservation;
                    readonly people: BookedReservationPeople;
                  }>()
                )
              : invitees
                  .findBookedPeople(getBookedPeopleQuery(stored))
                  .pipe(
                    Effect.map(Option.map((people) => ({ stored, people })))
                  )
          )
        );

      const inviteeReservation = (
        reservation: WorkspaceReservationDetails
      ): ReservationInviteeEmailReservation => ({
        reservedFrom: reservation.reservedFrom,
        reservedUntil: reservation.reservedUntil,
        bookedBy: getBookerName(reservation),
        ...(reservation.reservationDetails.kind === "table" && {
          teamTable: { name: reservation.placement.table?.name },
        }),
      });

      // Idempotent provider retries resend the same link, so the token is
      // a pure function of the invitee; anchor issuance at the reservation's
      // immutable start, as the booker's access link is.
      const createInvitationUrl = Effect.fn(
        "ReservationInvitations.createInvitationUrl"
      )(function* (
        reservation: WorkspaceReservationDetails,
        inviteeId: ReservationInviteeId,
        locale: Locale
      ) {
        const origin = yield* workspaceCallbackOriginConfig.pipe(
          Effect.mapError(
            (cause) =>
              new EmailServiceError(
                "Reservation invitation origin is unavailable.",
                cause
              )
          )
        );
        const invitationToken = yield* createReservationInvitationToken(
          { orderId: reservation.id, inviteeId, locale },
          { now: () => reservation.reservedFrom.epochMilliseconds }
        );
        return new URL(
          getReservationInvitationPath({
            locale,
            orderId: reservation.id,
            invitationToken,
            setBypassCookie: true,
          }),
          origin
        ).toString();
      });

      const render = (input: {
        readonly reservation: WorkspaceReservationDetails;
        readonly to: InviteeEmail;
        readonly category: string;
        readonly idempotencyKey: string;
        readonly element: React.ReactElement;
        readonly subject: string;
      }) =>
        renderWorkspaceEmail(input.element).pipe(
          Effect.map(
            (rendered): InviteeNoticeEmail => ({
              from: emailConfig.defaultFrom,
              to: { email: input.to },
              replyTo: workspaceEmailRecipient,
              subject: input.subject,
              html: rendered.html,
              text: rendered.text,
              tags: [input.category],
              idempotencyKey: input.idempotencyKey,
              sensitiveContent: true,
              metadata: {
                deploymentEnvironment,
                source: invitationSource,
                workspaceReservationId: input.reservation.id,
              },
            })
          )
        );

      return ReservationInvitations.of({
        bookerPeople: (reservation) =>
          loadBooked(reservation).pipe(
            Effect.map(
              Option.map(
                ({ people }): ReservationEmailPeople => ({
                  ...(people.contactAttends && {
                    contactName: getBookerName(reservation),
                  }),
                  invitees: people.invitees.map(({ email }) => email),
                })
              )
            ),
            Effect.tapError(() =>
              Effect.logWarning(
                "Reservation people for the booker unavailable",
                {
                  code: "reservation.invitation.people-failed",
                }
              )
            ),
            Effect.orElseSucceed(() => Option.none())
          ),
        renderNotice: Effect.fn("ReservationInvitations.renderNotice")(
          function* (input) {
            const { reservation, invitee, noticeId, restoredAccess } = input;
            const props = {
              locale: getEmailLocale(reservation.locale),
              reservation: inviteeReservation(reservation),
            };
            return yield* Match.value(input.kind).pipe(
              Match.when(
                "invitation",
                Effect.fnUntraced(function* () {
                  const invitation = {
                    ...props,
                    invitationUrl: yield* createInvitationUrl(
                      reservation,
                      invitee.id,
                      props.locale
                    ),
                  };
                  return yield* render({
                    reservation,
                    to: invitee.email,
                    category: "workspace-reservation-invitation",
                    idempotencyKey: `reservation-invitation:${noticeId}`,
                    element: <ReservationInvitationEmail {...invitation} />,
                    subject: reservationInvitationEmailSubject(invitation),
                  });
                })
              ),
              Match.when("cancellation", () =>
                render({
                  reservation,
                  to: invitee.email,
                  category: "workspace-reservation-invitee-cancellation",
                  idempotencyKey: `reservation-invitee-cancelled:${noticeId}`,
                  element: <ReservationInviteeCancellationEmail {...props} />,
                  subject: reservationInviteeCancellationEmailSubject(props),
                })
              ),
              Match.when(
                "restoration",
                Effect.fnUntraced(function* () {
                  const restored = {
                    ...props,
                    ...(restoredAccess &&
                      restoredAccess !== "past" && {
                        invitationUrl: yield* createInvitationUrl(
                          reservation,
                          invitee.id,
                          props.locale
                        ),
                        accessReissued: restoredAccess === "issued",
                      }),
                  };
                  return yield* render({
                    reservation,
                    to: invitee.email,
                    category: "workspace-reservation-invitee-restoration",
                    idempotencyKey: `reservation-invitee-restored:${noticeId}`,
                    element: (
                      <ReservationInviteeRestorationEmail {...restored} />
                    ),
                    subject: reservationInviteeRestorationEmailSubject(props),
                  });
                })
              ),
              Match.exhaustive
            );
          }
        ),
      });
    })
  );

  /** Over the caller's database and its email service. */
  static LiveOverDatabase = this.Default.pipe(
    Layer.provide(
      Layer.merge(
        ReservationInvitees.LiveOverDatabase,
        WorkspaceReservationRepository.Default
      )
    )
  );
  /** Over the Workspace database and the caller's email service. */
  static Live = this.LiveOverDatabase.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}
