import type { DotyposService } from "@deskohub/dotypos";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { reportAnsweredFailure } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  AdminCampaignsRpcs,
  AdminCampaignsUnavailable,
  type CampaignOperationRequest,
} from "@deskohub/workspace-rpc";
import { Cause, Effect, Layer } from "effect";
import {
  answerUnavailable,
  logUnavailableCause,
} from "../../shared/answer-unavailable";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { ContainerAvailabilityInventory } from "../../shared/container-availability-inventory";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { RequireAdministratorDefault } from "../account/auth/rpc-session";
import { CurrentAdministrator } from "../administrators/backend/current-administrator";
import { calendarExpressionPhrasingLayer } from "./backend/calendar-expression-phrasing";
import {
  listAudienceDiscountGroups,
  PublishedCampaignEmails,
} from "./backend/campaign-composer-options";
import {
  campaignOperationErrorToJson,
  campaignOperationOutputToJson,
  decodeCampaignOperationCall,
  encodedCampaignOperationInput,
} from "./backend/campaign-operation-wire";
import { CampaignOperations } from "./backend/campaign-operations.service";
import { OperationRequestLedger } from "./backend/operation-request-ledger.service";

/**
 * The port as the Admin UI runs it. Each operation connects only to the
 * providers it reads, and sends are queued on Cloud Tasks. The UI applies each
 * request directly, as it does locally: Workspace RPC doesn't retry a call
 * on its own.
 */
const hostedOperations = Layer.merge(
  CampaignOperations.Live.pipe(
    Layer.provide(
      Layer.mergeAll(
        calendarExpressionPhrasingLayer,
        ContainerAvailabilityInventory,
        ConfiguredCloudTasksPublisher
      )
    )
  ),
  OperationRequestLedger.unscoped
);

const orUnavailable = answerUnavailable(() => new AdminCampaignsUnavailable());

/** Runs one call through the port, with the port's failure as data. */
const runOperation = Effect.fn("AdminCampaigns.runOperation")(function* (
  call: typeof CampaignOperationRequest.Type
) {
  const answer = yield* decodeCampaignOperationCall(call).pipe(
    Effect.flatMap((decoded) =>
      encodedCampaignOperationInput(decoded).pipe(
        Effect.flatMap((input) =>
          CampaignOperations.use((operations) =>
            operations.invoke(decoded.operation, input)
          )
        ),
        Effect.flatMap((output) =>
          campaignOperationOutputToJson(decoded.operation, output)
        ),
        Effect.map((output) => ({ _tag: "Success" as const, output }))
      )
    ),
    Effect.catchTags({
      OperationUnauthorized: (error) => failureOf(error),
      OperationInputInvalid: (error) => failureOf(error),
      OperationConflict: (error) => failureOf(error),
      OperationNotFound: (error) => failureOf(error),
      // The encoded failure carries no cause, so this is the last to know it.
      OperationUnavailable: (error) =>
        Effect.andThen(
          logUnavailableCause(error, Cause.fail(error)),
          failureOf(error)
        ),
      OperationInProgress: (error) => failureOf(error),
    })
  );
  return answer;
});

const failureOf = (error: Parameters<typeof campaignOperationErrorToJson>[0]) =>
  reportAnsweredFailure(error._tag).pipe(
    Effect.andThen(campaignOperationErrorToJson(error)),
    Effect.map((encoded) => ({ _tag: "Failure" as const, error: encoded }))
  );

/**
 * The handlers, each over the one source it reads, built for each call. A
 * container without a source refuses the calls that read it as unavailable
 * instead of stopping the Workspace API at startup.
 */
export const adminCampaignsRpcHandlersOver = <E1, R1, E2, R2, E3, R3>({
  operations,
  publishedEmails,
  dotypos,
}: {
  readonly operations: Layer.Layer<
    CampaignOperations | OperationRequestLedger,
    E1,
    R1
  >;
  readonly publishedEmails: Layer.Layer<PublishedCampaignEmails, E2, R2>;
  readonly dotypos: Layer.Layer<DotyposService, E3, R3>;
}) =>
  AdminCampaignsRpcs.toLayer(
    AdminCampaignsRpcs.of({
      "AdminCampaigns.runOperation": (call) =>
        CurrentAdministrationCaller.pipe(
          Effect.flatMap(({ actor }) =>
            runOperation(call).pipe(
              Effect.provideService(CurrentAdministrator, actor),
              Effect.provide(operations)
            )
          ),
          orUnavailable
        ),
      "AdminCampaigns.listPublishedEmails": () =>
        PublishedCampaignEmails.use((emails) => emails.list).pipe(
          Effect.provide(publishedEmails),
          orUnavailable,
          Effect.withSpan("AdminCampaigns.listPublishedEmails")
        ),
      "AdminCampaigns.listDiscountGroups": () =>
        listAudienceDiscountGroups.pipe(
          Effect.provide(dotypos),
          orUnavailable,
          Effect.withSpan("AdminCampaigns.listDiscountGroups")
        ),
    })
  );

/**
 * The campaign administration handlers and the administrator gate they run
 * behind.
 */
export const AdminCampaignsRpcHandlers = Layer.merge(
  adminCampaignsRpcHandlersOver({
    operations: hostedOperations,
    publishedEmails: PublishedCampaignEmails.Default,
    dotypos: ContainerDotypos,
  }),
  RequireAdministratorDefault
);
