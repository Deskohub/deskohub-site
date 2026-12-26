import * as Duration from "effect/Duration";

/**
 * How long the Workspace API may work on one request before the platform stops
 * it. A caller that waits for the result must wait longer than this.
 */
export const workspaceApiRequestLimit = Duration.seconds(300);
