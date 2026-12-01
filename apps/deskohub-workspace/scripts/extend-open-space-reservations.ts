/**
 * Extends Open Space bookings that still end at 17:00 to the next Prague
 * midnight. Dry run by default; pass `--apply` to write. `--from=YYYY-MM-DD`
 * picks the first service date (default 2026-12-01). Prints a JSON report.
 */
import "../shared/polyfills/temporal";

import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import {
  extendOpenSpaceReservations,
  OpenSpaceExtensionStore,
} from "@deskohub/workspace-backend/features/reservation/backend/extend-open-space-reservations";
import { Effect, Layer } from "effect";
import { ReservationAccessService } from "@/features/reservation-access/backend/reservation-access.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { runStandaloneWorkspaceEffect } from "../shared/backend/standalone-workspace-effect";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const fromDate =
  args.find((arg) => arg.startsWith("--from="))?.slice("--from=".length) ??
  "2026-12-01";

if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
  process.stderr.write("--from must be YYYY-MM-DD\n");
  process.exit(1);
}

const report = await extendOpenSpaceReservations({ apply, fromDate }).pipe(
  Effect.provide(
    Layer.mergeAll(
      OpenSpaceExtensionStore.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      ),
      WorkspaceDatabaseAdvisoryLock.Default,
      WorkspaceDotyposLayer,
      ReservationAccessService.Live
    )
  ),
  runStandaloneWorkspaceEffect("reservation.extendOpenSpaceReservations")
);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
