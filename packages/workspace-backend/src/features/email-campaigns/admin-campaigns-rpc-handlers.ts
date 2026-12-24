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
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { RequireAdministratorDefault } from "../account/auth/rpc-session";
import { CurrentAdministrator } from "../administrators/backend/current-administrator";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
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
 * The port as the Admin UI runs it, and Dotypos for the audience lookups, with advisory availability read from
 * the providers and sends queued on Cloud Tasks. The UI applies each
 * request directly, as it does locally: Workspace RPC doesn't retry a call
 * on its own.
 */
const operationsLive = Layer.mergeAll(
  CampaignOperations.Live.pipe(
    Layer.provide(calendarExpressionPhrasingLayer),
    Layer.provide(AdvisoryAvailabilityInventory.Provider),
    Layer.provide(
      Layer.mergeAll(
        ContainerDotypos,
        GoogleCalendarWorkspaceLimitationsService.Default.pipe(
          Layer.provide(
            Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
          )
        ),
        ConfiguredCloudTasksPublisher
      )
    )
  ),
  OperationRequestLedger.unscoped,
  ContainerDotypos,
  PublishedCampaignEmails.Default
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

type PortServices =
  | CampaignOperations
  | OperationRequestLedger
  | DotyposService
  | PublishedCampaignEmails;

/** The handlers with each call scoped to the port it provides. */
const handlersWith = <Provided = never, ProvisionError = never>(
  withPort: <A, E>(
    effect: Effect.Effect<A, E, PortServices>
  ) => Effect.Effect<A, E | ProvisionError, Provided>
) =>
  AdminCampaignsRpcs.toLayer(
    AdminCampaignsRpcs.of({
      "AdminCampaigns.runOperation": (call) =>
        CurrentAdministrationCaller.pipe(
          Effect.flatMap(({ actor }) =>
            runOperation(call).pipe(
              Effect.provideService(CurrentAdministrator, actor),
              withPort
            )
          ),
          orUnavailable
        ),
      "AdminCampaigns.listPublishedEmails": () =>
        withPort(PublishedCampaignEmails.use((emails) => emails.list)).pipe(
          orUnavailable,
          Effect.withSpan("AdminCampaigns.listPublishedEmails")
        ),
      "AdminCampaigns.listDiscountGroups": () =>
        withPort(listAudienceDiscountGroups).pipe(
          orUnavailable,
          Effect.withSpan("AdminCampaigns.listDiscountGroups")
        ),
    })
  );

/** The handlers over the port already in context. */
export const AdminCampaignsRpcHandlersOver = Layer.unwrap(
  Effect.map(Effect.context<PortServices>(), (port) =>
    handlersWith((effect) => Effect.provide(effect, port))
  )
);

/**
 * The campaign administration handlers and the administrator gate they run
 * behind. The port and its providers are built for each call, so a
 * container without Dotypos or the database refuses the call as
 * unavailable instead of stopping the Workspace API at startup.
 */
export const AdminCampaignsRpcHandlers = Layer.merge(
  handlersWith<
    Layer.Services<typeof operationsLive>,
    Layer.Error<typeof operationsLive>
  >((effect) => Effect.provide(effect, operationsLive)),
  RequireAdministratorDefault
);
