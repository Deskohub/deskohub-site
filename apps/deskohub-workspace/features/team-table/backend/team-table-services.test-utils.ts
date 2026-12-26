import { Effect, Layer } from "effect";
import { OpenSpaceTableMoves } from "./open-space-table-moves";
import { TeamTableHoldClaims } from "./team-table-hold-claims";
import { TeamTableInventory } from "./team-table-inventory";
import { TeamTableReleaseGate } from "./team-table-release-gate";

/** For tests whose orders are no Team Tables. Any use fails the test. */
export const unusedTeamTableHolds = Layer.merge(
  Layer.mock(TeamTableHoldClaims, {}),
  Layer.mock(OpenSpaceTableMoves, {})
);

/** Availability with Team Tables unreleased. Reading their bookings fails the test. */
export const unreleasedTeamTables = Layer.merge(
  TeamTableReleaseGate.fromDecision(false),
  Layer.succeed(TeamTableInventory, () =>
    Effect.die("Team Table bookings must not be read")
  )
);
