import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";

/**
 * A pass withdrawal or change normally finishes within minutes. After this long
 * staff are told, whatever holds it up, including a job that stopped running.
 */
const heldUpAfter = { hours: 1 } as const;

/** What was asked for by then and hasn't finished is held up. */
export const heldUpBefore = Effect.map(currentInstant, (now) =>
  now.subtract(heldUpAfter)
);
