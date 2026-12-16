import { workspaceClientEnvSchema } from "@deskohub/workspace-domain/shared/env/client-env.schema";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { createEnv } from "@t3-oss/env-core";
import { Predicate } from "effect";
import { createWorkspaceEnvSchemas } from "./workspace-env.schema";

/** Messages that replace an issue's own, which may echo a configured secret. */
const sanitizedIssueMessages = [
  [
    "POSTHOG_FEATURE_FLAG_OVERRIDES",
    "Invalid PostHog feature flag override configuration.",
  ],
  ["BETTER_AUTH_SECRETS", "Invalid Better Auth secret configuration."],
  [
    "REVIEW_ACCOUNT_CREDENTIALS",
    "Invalid review account credential configuration.",
  ],
  ["GOOGLE_CLIENT_SECRET", "Invalid Google sign-in configuration."],
  [
    "IGLOOHOME_CLIENT_SECRET",
    "Invalid Igloohome client credential configuration.",
  ],
  ["EMAIL_API_KEY", "Invalid email delivery configuration."],
  [
    "ANALYTICS_WAREHOUSE_SOURCE_TOKEN",
    "Invalid analytics warehouse source token configuration.",
  ],
  ["CRON_SECRET", "Invalid production cron authentication configuration."],
] as const;

/**
 * Validation options every Workspace environment host shares: failures are
 * reported without echoing configured values, and server variables are
 * unreadable on the client.
 */
export const workspaceEnvValidationOptions = {
  emptyStringAsUndefined: true,
  onValidationError: (issues: readonly StandardSchemaV1.Issue[]): never => {
    const sanitizedIssues = issues.map((issue) => {
      const hasPath = (key: string) =>
        issue.path?.some((segment) =>
          Predicate.isObject(segment) ? segment.key === key : segment === key
        );
      const sanitized = sanitizedIssueMessages.find(([key]) => hasPath(key));
      return sanitized === undefined
        ? issue
        : { ...issue, message: sanitized[1] };
    });

    throw new Error(
      `Invalid workspace environment variables: ${JSON.stringify(sanitizedIssues, null, 2)}`
    );
  },
  onInvalidAccess: (variable: string): never => {
    throw new Error(
      `Attempted to access server-side workspace environment variable '${variable}' on the client`
    );
  },
} as const;

/** Every variable a Workspace host reads, as raw strings. */
export type WorkspaceRuntimeEnv<Key extends string = string> = Readonly<
  Record<
    | keyof ReturnType<
        typeof createWorkspaceEnvSchemas<Key>
      >["workspaceServerEnvSchema"]["fields"]
    | keyof typeof workspaceClientEnvSchema.fields,
    string | undefined
  >
>;

/**
 * Validates a Workspace runtime environment on any host. A host that rewrites
 * environment reads at build time, such as Next, supplies its own statically
 * named reads as `runtimeEnv`.
 */
export const createWorkspaceEnv = <const Key extends string>({
  featureFlagKeys,
  runtimeEnv,
}: {
  readonly featureFlagKeys: readonly Key[];
  readonly runtimeEnv: WorkspaceRuntimeEnv<Key>;
}) => {
  const { createEnvironmentSchema, workspaceServerEnvSchema } =
    createWorkspaceEnvSchemas(featureFlagKeys);

  return createEnv({
    server: workspaceServerEnvSchema.fields,
    clientPrefix: "NEXT_PUBLIC_",
    client: workspaceClientEnvSchema.fields,
    runtimeEnv: { ...runtimeEnv },
    createFinalSchema: createEnvironmentSchema,
    ...workspaceEnvValidationOptions,
  });
};
