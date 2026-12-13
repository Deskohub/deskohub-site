import { isMatchingSecret } from "@deskohub/secret-comparison";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  PreviewNeonBranchId,
  PreviewRuntimeBinding,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewRuntimeGeneration,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { WorkspaceServiceRole } from "@deskohub/workspace-cloud-run/service-role";
import { developmentApiSecret } from "@deskohub/workspace-rpc/development";
import { Config, Effect, Layer, Redacted } from "effect";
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

/** The public `webhooks` service has no backend preview. */
type PreviewServiceRole = Exclude<WorkspaceServiceRole, "webhooks">;

const previewServices = {
  api: "workspace-api-preview",
  "tasks-worker": "workspace-tasks-preview",
  "scheduler-worker": "workspace-scheduler-preview",
} satisfies Record<PreviewServiceRole, string>;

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

const previewProof = (role: PreviewServiceRole) =>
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

    // Only deterministic Cloud Run URLs identify the service in the hostname.
    const workerOriginPrefix = `https://${workerTag}---${previewServices["tasks-worker"]}-`;
    if (
      !workerOrigin.startsWith(workerOriginPrefix) ||
      !/^[0-9]{1,12}\.europe-west1\.run\.app$/.test(
        workerOrigin.slice(workerOriginPrefix.length)
      )
    ) {
      return undefined;
    }

    if (role === "api") {
      const databaseUrl = yield* Config.Redacted("DATABASE_URL");
      const connectionString = Redacted.value(databaseUrl);
      const url = URL.parse(connectionString);
      // The Postgres driver lets query parameters override the URL endpoint.
      if (
        !url ||
        (url.port !== "" && url.port !== "5432") ||
        url.searchParams.has("host") ||
        url.searchParams.has("port") ||
        url.searchParams.has("dbname") ||
        url.searchParams.has("options") ||
        previewDatabaseEndpoint(connectionString) !== binding.databaseEndpoint
      ) {
        return undefined;
      }
    }

    return {
      commitSha: binding.commitSha,
      cloudRunRevision,
      generation: previewRuntimeGeneration(binding),
      workerTag,
    };
  }).pipe(Effect.orElseSucceed(() => undefined));

const probePath = "/api/internal/backend-preview";
const privateHeaders = { "cache-control": "private, no-store" };
const unavailable = HttpServerResponse.empty({
  status: 503,
  headers: privateHeaders,
});

// A preview client must never dispatch on a revision without a preview binding.
export const rejectPreviewGeneration = HttpRouter.middleware((httpEffect) =>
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
  apiRoutes: (path: WorkspaceRpcPath) => Layer.Layer<never, E, R>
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

      const proof = role === "webhooks" ? undefined : yield* previewProof(role);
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
      // Worker handlers move to Cloud Run in their own cutovers.
      const roleRoutes =
        role === "api" ? apiRoutes(previewRpcPath) : Layer.empty;
      return Layer.merge(
        healthRoutes,
        Layer.merge(roleRoutes, probe).pipe(Layer.provide(requireGeneration))
      );
    })
  );
