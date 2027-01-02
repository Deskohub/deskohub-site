import "server-only";

import type { GoogleInvoker } from "@deskohub/google-oidc";
import { backendEnv } from "@/env";

const googleInvoker = (
  email: string | undefined,
  audience: string | undefined
): GoogleInvoker | undefined =>
  email && audience ? { email, audience } : undefined;

/** The invoker Cloud Tasks queues deliver as, when both settings are set. */
export const cloudTasksInvoker = () =>
  googleInvoker(
    backendEnv.WORKSPACE_TASKS_INVOKER_EMAIL,
    backendEnv.WORKSPACE_TASKS_AUDIENCE
  );
