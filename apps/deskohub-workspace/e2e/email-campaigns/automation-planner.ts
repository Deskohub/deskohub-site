import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { WorkspaceE2EEnvironment } from "../e2e-env";
import { type WorkspaceE2EError, workspaceE2EError } from "../errors";
import { pollUntil } from "../polling";
import { addRedaction } from "../redaction";

export const automationPlannerPath = "/api/cron/workspace/email-automations";

const schedulerAudience =
  "https://workspace-scheduler-nightly-759037106024.europe-west1.run.app";
const schedulerOriginPattern =
  /^https:\/\/g-[0-9a-f]{16}---workspace-scheduler-nightly-759037106024\.europe-west1\.run\.app$/;
const plannerOperation = "run the email automation planner";

export const resolveAutomationPlanner = (
  environment: Pick<
    WorkspaceE2EEnvironment,
    | "WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN"
    | "WORKSPACE_E2E_AUTOMATION_INVOKER"
  >
) => {
  const origin = environment.WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN;
  const invoker = environment.WORKSPACE_E2E_AUTOMATION_INVOKER;
  if (
    !origin ||
    !schedulerOriginPattern.test(origin) ||
    !invoker ||
    !/^workspace-nightly-[a-z0-9-]+@deskohub-workspace-sandbox\.iam\.gserviceaccount\.com$/.test(
      invoker
    )
  ) {
    throw workspaceE2EError(
      "The nightly automation journey requires a tagged sandbox scheduler origin and its sandbox invoker",
      { operation: plannerOperation }
    );
  }
  return { origin, invoker };
};

const execFileAsync = promisify(execFile);

const googleIdentityToken = async (invoker: string, signal: AbortSignal) => {
  const { stdout } = await execFileAsync(
    "gcloud",
    ["auth", "print-access-token", "--quiet"],
    { signal }
  );
  const accessToken = stdout.trim();
  if (!accessToken) {
    throw new Error("Google access token unavailable");
  }
  addRedaction(accessToken, true);

  const response = await fetch(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(invoker)}:generateIdToken`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ audience: schedulerAudience, includeEmail: true }),
      redirect: "error",
      signal,
    }
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Google identity token mint failed");
  }
  const payload: unknown = await response.json();
  if (
    !payload ||
    typeof payload !== "object" ||
    !("token" in payload) ||
    typeof payload.token !== "string" ||
    !payload.token.trim()
  ) {
    throw new Error("Google identity token unavailable");
  }
  return payload.token;
};

/** Calls the same planner route as Cloud Scheduler, with its Google identity. */
export const tickAutomationPlanner = (input: {
  readonly target: ReturnType<typeof resolveAutomationPlanner>;
  readonly fetch?: typeof fetch;
  readonly identityToken?: typeof googleIdentityToken;
  readonly timeoutMs: number;
}): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      catch: () =>
        workspaceE2EError("The sandbox automation planner request failed", {
          operation: plannerOperation,
        }),
      try: async (signal) => {
        const deadline = AbortSignal.any([
          signal,
          AbortSignal.timeout(input.timeoutMs),
        ]);
        const token = await (input.identityToken ?? googleIdentityToken)(
          input.target.invoker,
          deadline
        );
        addRedaction(token, true);
        return (input.fetch ?? fetch)(
          new URL(automationPlannerPath, input.target.origin),
          {
            headers: { authorization: `Bearer ${token}` },
            redirect: "manual",
            signal: deadline,
          }
        );
      },
    });
    yield* Effect.promise(async () => {
      await response.body?.cancel().catch(() => undefined);
    });
    if (!response.ok) {
      return yield* workspaceE2EError(
        `The email automation planner answered ${response.status}`,
        { operation: plannerOperation }
      );
    }
  });

/**
 * Ticks the planner, then observes the engine's progress, until `observe`
 * yields a value. Each tick publishes the units the previous one planned, and
 * queue consumers chain follow-up units between ticks.
 */
export const pollAutomationEngine = <A, E, R>(input: {
  readonly intervalMs: number;
  readonly label: string;
  readonly observe: Effect.Effect<A | undefined, E, R>;
  readonly tick: Effect.Effect<void, WorkspaceE2EError>;
  readonly timeoutMs: number;
}) =>
  pollUntil(input.tick.pipe(Effect.andThen(input.observe)), {
    intervalMs: input.intervalMs,
    label: input.label,
    timeoutMs: input.timeoutMs,
  });
