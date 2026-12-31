import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { seedPreviewDotyposFixture } from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

export const seedAdministratorHistory = Effect.fnUntraced(function* ({
  db,
  provider,
  count,
  author,
  customerId,
}: {
  readonly db: WorkspacePostgresSuiteDatabase["db"];
  readonly provider: ReturnType<typeof seedPreviewDotyposFixture>;
  readonly count: number;
  readonly author: CustomerAccountId;
  readonly customerId: DotyposCustomerId;
}) {
  const fixtures = workspaceFixtures(db);
  const day = getCurrentWorkspaceDate().subtract({ days: 1 });
  const rows = yield* Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    Effect.fnUntraced(function* (index) {
      const startsAt = day
        .toZonedDateTime({
          timeZone: workspaceSiteConstants.location.timeZone,
          plainTime: "09:00",
        })
        .add({ hours: 2 * index })
        .toInstant();
      const booking = yield* provider.service.createReservation({
        customerId,
        tableId: provider.tableId,
        startDate: temporalInstantToDate(startsAt),
        endDate: temporalInstantToDate(startsAt.add({ hours: 1 })),
        status: "CONFIRMED",
        seats: 1,
      });
      return yield* fixtures.reservation({
        author,
        customer: customerId,
        stage: {
          reservation: "confirmed",
          payment: "paid",
          fulfillment: "fulfilled",
        },
        overrides: { dotyposReservationId: booking.id },
      });
    })
  );
  const reservationIds = rows.map((row) => row.id).sort();
  return { day, reservationIds };
});
