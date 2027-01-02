import "server-only";

import {
  backendRevisionHeader,
  PreviewRuntimeBinding,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewRuntimeGeneration,
  previewServiceOrigin,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { BackendUnavailable } from "@deskohub/workspace-rpc";
import {
  Config,
  Data,
  Duration,
  Effect,
  Option,
  Redacted,
  Schema,
} from "effect";
import { selectDeploymentStageSetting } from "@/shared/deployment/deployment-stage-setting";
import { currentPreviewFrontendRequest } from "./preview-frontend-request-scope.server";

export interface WorkspacePreviewBinding {
  /** An installed revision must never be treated as a manual pilot target. */
  readonly installed?: true;
  readonly commitSha: string;
  readonly branchTag: string;
  readonly generation: string;
}

export class PreviewBackendUnavailable extends Data.TaggedError(
  "PreviewBackendUnavailable"
)<{
  readonly reason: BackendUnavailable["reason"] | "configuration" | "timeout";
  readonly status?: number | undefined;
  readonly timeoutMs?: number;
  readonly causeName?: string;
}> {}

export const failPreviewBackend = Effect.fnUntraced(function* (
  details: ConstructorParameters<typeof PreviewBackendUnavailable>[0]
) {
  const { causeName, ...diagnostics } = details;
  yield* Effect.logWarning("Workspace preview backend unavailable", {
    ...diagnostics,
    causeType: causeName,
  });
  return yield* new PreviewBackendUnavailable(details);
});

const transportSetting = (name: string) =>
  Config.schema(Schema.Literals(["local", "rpc"]), name).pipe(
    Config.withDefault("local")
  );

const runtimeSettings = Config.all({
  VERCEL_ENV: Config.String("VERCEL_ENV").pipe(Config.withDefault("")),
  WORKSPACE_DEPLOYMENT_STAGE: Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  ),
  host: Config.String("WORKSPACE_RUNTIME_HOST").pipe(
    Config.withDefault("vercel")
  ),
});

// A branch-scoped API origin selects the entire manually deployed generation.
// A stale per-feature setting must never send a bound preview back to Vercel.
const selectPreviewTransport = Effect.fnUntraced(function* (
  settings: Effect.Success<typeof runtimeSettings>
) {
  if (settings.VERCEL_ENV !== "preview") return undefined;
  const origin = yield* Config.option(Config.String("WORKSPACE_API_ORIGIN"));
  if (Option.isNone(origin)) return undefined;
  return selectDeploymentStageSetting(settings) === "preview" &&
    settings.host === "vercel" &&
    origin.value === previewServiceOrigin("api")
    ? ("preview-rpc" as const)
    : ("unclassified-rpc" as const);
});

export const activeScopedPreviewRequest = Effect.fnUntraced(function* () {
  const scoped = currentPreviewFrontendRequest();
  if (scoped === undefined) return undefined;
  if (!scoped.isActive()) {
    return yield* failPreviewBackend({ reason: "authorization" });
  }
  return scoped.record;
});

export const previewTransport = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped !== undefined) return "preview-rpc" as const;
  return yield* selectPreviewTransport(yield* runtimeSettings);
});

const resolveTransport = Effect.fnUntraced(function* (name: string) {
  const settings = yield* runtimeSettings;
  const preview = yield* selectPreviewTransport(settings);
  if (preview !== undefined) return preview;
  const transport = yield* transportSetting(name);
  if (transport === "local") return transport;
  if (settings.VERCEL_ENV === "preview") return "unclassified-rpc";
  const stage = selectDeploymentStageSetting(settings);
  if (
    (stage === "development" || stage === "production") &&
    (settings.host === "container" || settings.VERCEL_ENV === stage)
  ) {
    return "rpc";
  }
  return "unclassified-rpc";
});

const previewBindingConfig = Config.all({
  commitSha: Config.String("VERCEL_GIT_COMMIT_SHA"),
  deploymentId: Config.String("VERCEL_DEPLOYMENT_ID"),
  branch: Config.schema(
    Schema.String.check(Schema.isMinLength(1)),
    "VERCEL_GIT_COMMIT_REF"
  ),
  databaseUrl: Config.Redacted("DATABASE_URL"),
});

export const workspacePreviewBinding: Effect.Effect<
  WorkspacePreviewBinding,
  PreviewBackendUnavailable
> = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped !== undefined) {
    return scoped.binding;
  }
  const { commitSha, deploymentId, branch, databaseUrl } =
    yield* previewBindingConfig.pipe(
      Effect.catch(() =>
        failPreviewBackend({
          reason: "configuration",
          causeName: "ConfigError",
        })
      )
    );
  const databaseEndpoint = previewDatabaseEndpoint(Redacted.value(databaseUrl));
  if (databaseEndpoint === undefined) {
    return yield* failPreviewBackend({ reason: "configuration" });
  }
  const binding = yield* Schema.decodeEffect(PreviewRuntimeBinding)({
    commitSha,
    deploymentId,
    branchTag: previewBackendBranchTag(branch),
    databaseEndpoint,
  }).pipe(
    Effect.catch(() =>
      failPreviewBackend({ reason: "configuration", causeName: "SchemaError" })
    )
  );
  return {
    commitSha: binding.commitSha,
    branchTag: binding.branchTag,
    generation: previewRuntimeGeneration(binding),
  };
});

const resolveBackend = Effect.fnUntraced(function* (
  setting: ReturnType<typeof resolveTransport>
) {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped !== undefined) {
    return {
      transport: "preview-rpc" as const,
      preview: scoped.binding,
    };
  }
  const transport = yield* setting;
  if (transport === "unclassified-rpc") {
    return yield* failPreviewBackend({ reason: "configuration" });
  }
  const preview =
    transport === "preview-rpc" ? yield* workspacePreviewBinding : undefined;
  return { transport, preview };
});

export const emailPreferencesBackend = resolveBackend(
  resolveTransport("WORKSPACE_EMAIL_PREFERENCES_TRANSPORT")
);
export const capabilitiesBackend = resolveBackend(
  resolveTransport("WORKSPACE_CAPABILITIES_TRANSPORT")
);
export const accountBackend = resolveBackend(
  resolveTransport("WORKSPACE_ACCOUNT_TRANSPORT")
);
export const customerApiBackend = resolveBackend(
  resolveTransport("WORKSPACE_CUSTOMER_API_TRANSPORT")
);
export const agentToolsBackend = resolveBackend(
  resolveTransport("WORKSPACE_AGENT_TOOLS_TRANSPORT")
);
export const adminApiBackend = resolveBackend(
  resolveTransport("WORKSPACE_ADMIN_API_TRANSPORT")
);
export const avatarBackend = resolveBackend(
  resolveTransport("WORKSPACE_AVATAR_TRANSPORT")
);
export const referralsBackend = resolveBackend(
  resolveTransport("WORKSPACE_REFERRALS_TRANSPORT")
);
export const legalBackend = resolveBackend(
  resolveTransport("WORKSPACE_LEGAL_TRANSPORT")
);
export const checkoutBackend = resolveBackend(
  resolveTransport("WORKSPACE_CHECKOUT_TRANSPORT")
);
export const administrationBackend = resolveBackend(
  resolveTransport("WORKSPACE_ADMIN_TRANSPORT")
);
export const mobileBackend = resolveBackend(
  resolveTransport("WORKSPACE_MOBILE_TRANSPORT")
);
export const passesBackend = resolveBackend(
  resolveTransport("WORKSPACE_PASSES_TRANSPORT")
);
export const galleryBackend = resolveBackend(
  resolveTransport("WORKSPACE_GALLERY_TRANSPORT")
);
export const webMcpBackend = resolveBackend(
  resolveTransport("WORKSPACE_WEB_MCP_TRANSPORT")
);
export const reservationReadsBackend = resolveBackend(
  resolveTransport("WORKSPACE_RESERVATION_READS_TRANSPORT")
);
export const reservationInviteesBackend = resolveBackend(
  resolveTransport("WORKSPACE_RESERVATION_INVITEES_TRANSPORT")
);
export const protectedReservationReadsBackend = resolveBackend(
  resolveTransport("WORKSPACE_PROTECTED_RESERVATION_READS_TRANSPORT")
);
export const postOrderInvoiceBackend = resolveBackend(
  resolveTransport("WORKSPACE_POST_ORDER_INVOICE_TRANSPORT")
);
export const contactBackend = resolveBackend(
  resolveTransport("WORKSPACE_CONTACT_TRANSPORT")
);

// This is the immutable deployment hostname that preview provisioning verifies.
const previewAuthHost = Config.schema(
  Schema.String.check(
    Schema.isPattern(/^[a-z0-9-]+\.vercel\.app$/),
    Schema.makeFilter((host) => !host.includes("-git-"))
  ),
  "VERCEL_URL"
);

export const authBackend = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped !== undefined) {
    return {
      transport: "preview-rpc" as const,
      preview: scoped.binding,
      publicOrigin: scoped.publicOrigin,
    };
  }
  const backend = yield* resolveBackend(
    resolveTransport("WORKSPACE_AUTH_TRANSPORT")
  );
  const publicOrigin =
    backend.transport === "preview-rpc"
      ? `https://${yield* previewAuthHost}`
      : undefined;
  return { ...backend, publicOrigin };
});

export const previewBackendTarget = (
  audience: string,
  preview: WorkspacePreviewBinding
) => {
  const url = taggedCloudRunOrigin(audience, preview.branchTag);
  if (audience !== previewServiceOrigin("api") || url === undefined) {
    return failPreviewBackend({ reason: "configuration" });
  }
  const requestHeaders = { [previewGenerationHeader]: preview.generation };
  return Effect.succeed({
    url,
    path: "/rpc/preview" as const,
    requestHeaders,
    expectedResponseHeaders: {
      ...requestHeaders,
      [backendRevisionHeader]: preview.commitSha,
    },
  });
};

export const withPreviewBackendDeadline = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  duration: Duration.Input
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration,
      orElse: () =>
        failPreviewBackend({
          reason: "timeout",
          timeoutMs: Duration.toMillis(duration),
        }),
    })
  );
