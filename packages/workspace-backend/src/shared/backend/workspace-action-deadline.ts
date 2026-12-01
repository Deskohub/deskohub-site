import { Duration } from "effect";

/** The deadline of an action that sets none of its own. */
export const workspaceActionDeadline = Duration.seconds(45);
