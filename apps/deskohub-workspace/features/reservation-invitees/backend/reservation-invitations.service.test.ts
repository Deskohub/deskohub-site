import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { type Customer, DotyposReservationIdSchema } from "@deskohub/dotypos";
import { EmailConfigTag } from "@deskohub/email/backend/service";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import { m } from "@/features/i18n";
import type { WorkspaceReservationDetails } from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationInviteeIdSchema } from "@/features/reservation-invitees/reservation-invitee";
import { InviteeEmail } from "@/features/reservation-invitees/reservation-people";
import { workspaceDefaultFromAddress } from "@/shared/backend/config/email.config";
import { ReservationInvitations } from "./reservation-invitations.service";
import {
  type ReservationInvitee,
  ReservationInvitees,
} from "./reservation-invitees.service";

const reservationId = workspaceReservationIdSchema.make("office-order");
const booker: Customer = {
  _cloudId: "booker-id",
  firstName: "Alex",
  lastName: "Sample",
  companyName: null,
  email: testEmailAddress("invitations-booker"),
  phone: null,
  points: null,
  flags: "0",
  display: true,
  deleted: false,
};
const reservation = {
  id: reservationId,
  dotyposCustomerId: "booker-id",
  authorAccountId: null,
  dotyposReservationId: DotyposReservationIdSchema.make(
    "dotypos-reservation-id"
  ),
  reservationDetails: { kind: "office", seats: 3, dayCount: 1 },
  locale: "en-US",
  customer: booker,
  reservedFrom: Temporal.Instant.from("2026-11-17T23:00:00Z"),
  reservedUntil: Temporal.Instant.from("2026-11-18T23:00:00Z"),
  providerStatus: "CONFIRMED",
  seats: 3,
  placement: {},
} satisfies WorkspaceReservationDetails;

const invitee = (
  name: string
): ReservationInvitee & { readonly email: InviteeEmail } => ({
  id: reservationInviteeIdSchema.make(`invitee-${name}`),
  reservationId,
  position: 0,
  email: InviteeEmail.make(testEmailAddress(`invitations-${name}`)),
  lastInvitationSentAt: null,
  invitationSendCount: 0,
});

const run = <A, E>(
  operation: (
    invitations: typeof ReservationInvitations.Service
  ) => Effect.Effect<A, E>,
  invitees: ReadonlyArray<ReturnType<typeof invitee>> = []
) =>
  Effect.runPromise(
    Effect.flatMap(ReservationInvitations, operation).pipe(
      Effect.provide(
        ReservationInvitations.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EmailConfigTag, {
                provider: "console",
                defaultFrom: {
                  email: workspaceDefaultFromAddress,
                  name: "Deskohub Workspace",
                },
              }),
              Layer.mock(ReservationInvitees, {
                findBookedPeople: () =>
                  Effect.succeed(
                    Option.some({ contactAttends: true, invitees })
                  ),
              }),
              Layer.mock(WorkspaceReservationRepository, {
                findById: () =>
                  Effect.succeed(
                    workspaceReservationFixture({
                      id: reservationId,
                      reservationState: "confirmed",
                      reservationContactAttends: true,
                      reservationDetails: reservation.reservationDetails,
                      reservationCancelledAt: Temporal.Instant.from(
                        "2026-11-10T10:00:00Z"
                      ),
                    })
                  ),
              })
            )
          )
        )
      )
    )
  );

describe("ReservationInvitations", () => {
  test("uses the initial invitation key and a personal link that grants invitee access only", async () => {
    const message = await run((invitations) =>
      invitations.renderNotice({
        reservation,
        invitee: invitee("new"),
        kind: "invitation",
        noticeId: "notice-1",
      })
    );
    expect(message.to).toEqual({ email: testEmailAddress("invitations-new") });
    expect(message.idempotencyKey).toBe("reservation-invitation:notice-1");
    expect(message.html).toContain("invitationToken=");
    expect(message.html).not.toContain("accessToken=");
    expect(message.text).toContain("Alex Sample");
  });

  test("lists the booker and invitees for the booker's confirmation", async () => {
    expect(
      await run(
        (invitations) => invitations.bookerPeople(reservation),
        [invitee("listed")]
      )
    ).toEqual(
      Option.some({
        contactName: "Alex Sample",
        invitees: [testEmailAddress("invitations-listed")],
      })
    );
  });

  test("keys a cancellation to its durable notice and omits a personal URL", async () => {
    const message = await run((invitations) =>
      invitations.renderNotice({
        reservation,
        invitee: invitee("first"),
        kind: "cancellation",
        noticeId: "cancellation-1",
      })
    );
    expect(message.idempotencyKey).toBe(
      "reservation-invitee-cancelled:cancellation-1"
    );
    expect(message.html).not.toContain("invitationToken=");
  });

  test.each(["invitation", "cancellation", "restoration"] as const)(
    "names the assigned Team Table in its %s email",
    async (kind) => {
      const message = await run((invitations) =>
        invitations.renderNotice({
          reservation: {
            ...reservation,
            reservationDetails: {
              kind: "table",
              seats: 3,
              durationMinutes: 30,
            },
            reservedFrom: Temporal.Instant.from("2026-11-18T12:15:00Z"),
            reservedUntil: Temporal.Instant.from("2026-11-18T12:45:00Z"),
            placement: { table: { mode: "assigned", name: "Blue Table" } },
          },
          invitee: invitee(kind),
          kind,
          noticeId: "team-table-notice",
          restoredAccess: "link",
        })
      );
      expect(message.subject).toContain("Team Table");
      expect(message.text).toContain("Blue Table");
      expect(message.text).toMatch(/1:15.*1:45/);
    }
  );

  test.each([
    { restoredAccess: "link", codeIssued: false },
    { restoredAccess: "issued", codeIssued: true },
  ] as const)(
    "links a restored booking with access status $restoredAccess",
    async ({ restoredAccess, codeIssued }) => {
      const message = await run((invitations) =>
        invitations.renderNotice({
          reservation,
          invitee: invitee("restored"),
          kind: "restoration",
          noticeId: "restoration-1",
          restoredAccess,
        })
      );
      const newCodeNotice = m.officeInviteeRestorationNewAccessCode(
        {},
        { locale: "en-US" }
      );
      expect(message.html).toContain("invitationToken=");
      expect(message.text?.includes(newCodeNotice)).toBe(codeIssued);
    }
  );
});
