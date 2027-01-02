import "server-only";

/**
 * Replaces `in-process-workspace-backend.server` in every build that isn't a
 * preview or a development server, so those ship no backend to fall back to.
 */
export const startInProcessWorkspaceBackend = undefined;
