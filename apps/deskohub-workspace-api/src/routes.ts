import { isMatchingSecret } from "@deskohub/secret-comparison";
import {
  type WorkspaceHost,
  workspaceHost,
} from "@deskohub/workspace-backend/shared/workspace-host";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  nightlyWorkerServices,
  PreviewNeonBranchId,
  type PreviewRole,
  PreviewRuntimeBinding,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewRuntimeGeneration,
  previewServiceOrigin,
  previewServices,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { WorkspaceServiceRole } from "@deskohub/workspace-cloud-run/service-role";
import { developmentApiSecret } from "@deskohub/workspace-rpc/development";
import { Config, Effect, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authCleanupRoute } from "./auth-cleanup-route";
import { cacheInvalidationRoute } from "./cache-invalidation-route";
import { contractWithdrawalsRoute } from "./contract-withdrawals-route";
import {
  emailAutomationsRoute,
  emailAutomationUnitRoute,
  emailCampaignSendRoute,
} from "./email-campaign-routes";
import { fioAccountPollRoute } from "./fio-account-poll-route";
import { latePaymentRecoveryRoute } from "./late-payment-recovery-route";
import { latePaymentsRoute } from "./late-payments-route";
import {
  paidFulfillmentQueueRoute,
  paidFulfillmentReconciliationRoute,
} from "./paid-fulfillment-routes";
import { passPurchasesRoute } from "./pass-purchases-route";
import { paymentRefundsRoute } from "./payment-refunds-route";
import { postHogEmailDeliveriesRoute } from "./posthog-email-deliveries-route";
import {
  reservationHoldCleanupRoute,
  reservationHoldsRoute,
} from "./reservation-hold-cleanup-routes";
import { reservationInviteeNoticesRoute } from "./reservation-invitee-notices-route";
import { reservationInviteeRetentionRoute } from "./reservation-invitee-retention-route";
import {
  previewRpcPath,
  type WorkspaceRpcPath,
  workspaceRpcOptions,
} from "./rpc-options";
import { webhookRoutes } from "./webhooks/webhook-routes";

const previewBinding = Config.all({
  commitSha: Config.schema(
    PreviewRuntimeBinding.fields.commitSha,
    "WORKSPACE_PREVIEW_COMMIT_SHA"
  ),
  deploymentId: Config.schema(
    PreviewRuntimeBinding.fields.deploymentId,
    "WORKSPACE_PREVIEW_DEPLOYMENT_ID"
  ),
  branchTag: Config.schema(
    PreviewRuntimeBinding.fields.branchTag,
    "WORKSPACE_PREVIEW_BRANCH_TAG"
  ),
  databaseEndpoint: Config.schema(
    PreviewRuntimeBinding.fields.databaseEndpoint,
    "WORKSPACE_PREVIEW_DATABASE_ENDPOINT"
  ),
});

const previewProof = (role: PreviewRole) =>
  Effect.gen(function* () {
    const binding = yield* previewBinding;
    yield* Config.schema(
      PreviewNeonBranchId,
      "WORKSPACE_PREVIEW_NEON_BRANCH_ID"
    );
    const cloudRunRevision = yield* Config.String("K_REVISION");
    const workerOrigin = yield* Config.String(
      "WORKSPACE_PREVIEW_WORKER_ORIGIN"
    );
    const revisionPrefix = `${previewServices[role]}-`;
    const workerTag = cloudRunRevision.slice(revisionPrefix.length);
    if (
      !cloudRunRevision.startsWith(revisionPrefix) ||
      !/^g-[0-9a-f]{16}$/.test(workerTag)
    ) {
      return undefined;
    }

    if (
      workerOrigin !==
      taggedCloudRunOrigin(previewServiceOrigin("tasks-worker"), workerTag)
    ) {
      return undefined;
    }

    const databaseUrl = yield* Config.Redacted("DATABASE_URL");
    if (
      previewDatabaseEndpoint(Redacted.value(databaseUrl)) !==
      binding.databaseEndpoint
    ) {
      return undefined;
    }

    return {
      commitSha: binding.commitSha,
      cloudRunRevision,
      generation: previewRuntimeGeneration(binding),
      workerTag,
    };
  }).pipe(Effect.orElseSucceed(() => undefined));

const ordinaryStages: readonly string[] = [
  "production",
  "development",
  "sandbox",
];
const present = (setting: Config.Config<string>) =>
  Effect.map(Config.option(setting), Option.isSome);
const previewSettings = [
  Config.String("WORKSPACE_PREVIEW_COMMIT_SHA"),
  Config.String("WORKSPACE_PREVIEW_DEPLOYMENT_ID"),
  Config.String("WORKSPACE_PREVIEW_BRANCH_TAG"),
  Config.String("WORKSPACE_PREVIEW_NEON_BRANCH_ID"),
  Config.String("WORKSPACE_PREVIEW_DATABASE_ENDPOINT"),
  Config.String("WORKSPACE_PREVIEW_WORKER_ORIGIN"),
  Config.String("WORKSPACE_PREVIEW_APPLICATION_SETTINGS"),
];

/**
 * Only a named ordinary stage without a single preview setting proves an
 * ordinary host. The manual preview proves its generation, not a PR's own
 * installation, so it stays unproven too.
 */
const declaredHost = Effect.fnUntraced(function* (stage: string) {
  if (!ordinaryStages.includes(stage)) return workspaceHost("unproven");
  const declared = yield* Effect.forEach(previewSettings, present);
  return workspaceHost(declared.includes(true) ? "unproven" : "ordinary");
});

const probePath = "/api/internal/backend-preview";
const privateHeaders = { "cache-control": "private, no-store" };
const unavailable = HttpServerResponse.empty({
  status: 503,
  headers: privateHeaders,
});

// A preview client must never dispatch on a revision without a preview binding.
const rejectPreviewGeneration = HttpRouter.middleware((httpEffect) =>
  Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers }) =>
    headers[previewGenerationHeader] === undefined
      ? httpEffect
      : Effect.succeed(unavailable)
  )
).layer;

// The loopback server has no Cloud Run invoker check.
const authorizeDevelopment = (secret: Redacted.Redacted<string>) =>
  HttpRouter.middleware((dispatch) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers }) =>
      isMatchingSecret(
        headers.authorization ?? "",
        `Bearer ${Redacted.value(secret)}`
      )
        ? dispatch
        : Effect.succeed(
            HttpServerResponse.empty({ status: 401, headers: privateHeaders })
          )
    )
  ).layer;

export const workspaceRoutes = <E, R>(
  applicationRoutes: (path: WorkspaceRpcPath) => Layer.Layer<never, E, R>
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const role = yield* Config.schema(
        WorkspaceServiceRole,
        "WORKSPACE_SERVICE_ROLE"
      );
      const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
        Config.withDefault("")
      );
      const host = yield* declaredHost(stage);
      const apiRoutes = (
        path: WorkspaceRpcPath
      ): Layer.Layer<never, E, Exclude<R, WorkspaceHost>> =>
        applicationRoutes(path).pipe(Layer.provide(host));
      const proof =
        stage === "preview" && role !== "webhooks"
          ? yield* previewProof(role)
          : undefined;
      // Nightly workers share the preview stage but use a separate leased database.
      if (
        stage === "preview" &&
        !proof &&
        (role === "tasks-worker" || role === "scheduler-worker")
      ) {
        const service = yield* Config.String("K_SERVICE").pipe(
          Config.withDefault("")
        );
        if (service !== nightlyWorkerServices[role]) {
          return Layer.mergeAll(
            HttpRouter.add("GET", "/healthz", unavailable),
            HttpRouter.add("GET", "/health", unavailable),
            HttpRouter.add("GET", probePath, unavailable)
          );
        }
      }
      const health = HttpServerResponse.text("ok");
      const healthRoutes = Layer.mergeAll(
        role === "tasks-worker"
          ? Layer.mergeAll(
              cacheInvalidationRoute(stage === "preview"),
              emailAutomationUnitRoute(stage === "preview"),
              emailCampaignSendRoute(stage === "preview"),
              fioAccountPollRoute(stage === "preview"),
              latePaymentRecoveryRoute(stage === "preview"),
              paidFulfillmentQueueRoute(stage === "preview"),
              reservationHoldCleanupRoute(stage === "preview")
            )
          : Layer.empty,
        role === "webhooks" ? webhookRoutes() : Layer.empty,
        role === "scheduler-worker"
          ? Layer.mergeAll(
              authCleanupRoute(),
              contractWithdrawalsRoute(),
              latePaymentsRoute(),
              passPurchasesRoute(),
              emailAutomationsRoute(),
              reservationInviteeRetentionRoute(),
              reservationInviteeNoticesRoute(),
              paidFulfillmentReconciliationRoute(),
              reservationHoldsRoute(),
              paymentRefundsRoute(),
              postHogEmailDeliveriesRoute()
            )
          : Layer.empty,
        HttpRouter.add("GET", "/healthz", health),
        HttpRouter.add("GET", "/health", health)
      );
      if (stage !== "preview") {
        if (role !== "api") return healthRoutes;
        const guards =
          stage === "development"
            ? Layer.merge(
                rejectPreviewGeneration,
                authorizeDevelopment(yield* developmentApiSecret)
              )
            : rejectPreviewGeneration;
        return Layer.merge(
          healthRoutes,
          apiRoutes(workspaceRpcOptions.path).pipe(Layer.provide(guards))
        );
      }

      if (!proof) {
        const rpcUnavailable =
          role === "api"
            ? HttpRouter.add("POST", previewRpcPath, unavailable)
            : Layer.empty;
        return Layer.mergeAll(
          healthRoutes,
          rpcUnavailable,
          HttpRouter.add("GET", probePath, unavailable)
        );
      }

      const requireGeneration = HttpRouter.middleware((httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers }) =>
          headers[previewGenerationHeader] === proof.generation
            ? Effect.map(
                httpEffect,
                HttpServerResponse.setHeaders({
                  [backendRevisionHeader]: proof.commitSha,
                  [cloudRunRevisionHeader]: proof.cloudRunRevision,
                  [previewGenerationHeader]: proof.generation,
                })
              )
            : Effect.succeed(unavailable)
        )
      ).layer;
      // Cloud Run IAM protects this endpoint before the request reaches the app.
      const probe = HttpRouter.add(
        "GET",
        probePath,
        HttpServerResponse.json(proof, { headers: privateHeaders })
      );
      const roleRoutes =
        role === "api" ? apiRoutes(previewRpcPath) : Layer.empty;
      return Layer.merge(
        healthRoutes,
        Layer.merge(roleRoutes, probe).pipe(Layer.provide(requireGeneration))
      );
    })
  );
