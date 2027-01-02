import "server-only";

import {
  type AdministrationOperationError,
  campaignOperations,
} from "@deskohub/workspace-admin-api";
import {
  CampaignOperationCall,
  encodedCampaignOperationInput,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-operation-wire";
import { reportAnsweredFailure } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  installedCampaignOperationRefused,
  isInstalledCampaignOperationAllowed,
} from "@deskohub/workspace-domain/features/email-campaigns/installed-campaign-operations";
import { CallerForbidden } from "@deskohub/workspace-rpc";
import { Effect, Match, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import {
  type AdministrationPath,
  administrationHref,
} from "@/features/administration/administration-href";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import { CampaignOperations } from "../backend/campaign-operations.service";
import { emailCampaignsActionFailureCopy } from "./campaign-operation-failure";
import { campaignOperationCapabilities } from "./campaign-operation-query.server";
import type { CampaignOperationResult } from "./campaign-operations.actions";
import {
  invokeInstalledCampaignOperation,
  isInstalledCampaignDomainError,
} from "./installed-campaigns.server";

const toFailure = (
  error: AdministrationOperationError
): CampaignOperationResult => ({
  _tag: "Failure",
  category: error._tag,
  code: error.code,
  message: error.message,
});

const administratorRequired: CampaignOperationResult = {
  _tag: "Failure",
  category: "OperationUnauthorized",
  code: "administrator-required",
  message: "Administrator authentication is required.",
};

/** Runs the operation through the port, with its failure as data. */
const operationResult = (request: CampaignOperationCall) =>
  encodedCampaignOperationInput(request).pipe(
    Effect.flatMap((input) =>
      CampaignOperations.pipe(
        Effect.flatMap((operations) =>
          operations.invoke(request.operation, input)
        )
      )
    ),
    Effect.matchEffect({
      onFailure: (error) =>
        Effect.as(reportAnsweredFailure(error._tag), toFailure(error)),
      onSuccess: (output) =>
        Effect.succeed<CampaignOperationResult>({ _tag: "Success", output }),
    })
  );

/**
 * Runs one allowlisted campaign operation on a verified installed preview's
 * paired API. Unsafe operations and malformed inputs fail before dispatch;
 * auth refusals and stale/transport errors propagate to the action boundary
 * instead of being turned into domain failures.
 */
const installedOperationResult = Effect.fnUntraced(function* (
  request: CampaignOperationCall,
  client: WorkspaceRpcClient
) {
  if (!isInstalledCampaignOperationAllowed(request.operation)) {
    // No campaign handler runs on this path, so check the grant explicitly.
    if ((yield* client.currentAdministrationAccess()) !== "administrator") {
      return yield* new CallerForbidden();
    }
    const refused = installedCampaignOperationRefused(request.operation);
    yield* reportAnsweredFailure(refused._tag);
    return toFailure(refused);
  }
  return yield* encodedCampaignOperationInput(request).pipe(
    Effect.flatMap((input) =>
      invokeInstalledCampaignOperation(client, request.operation, input)
    ),
    Effect.map(
      (output): CampaignOperationResult => ({ _tag: "Success", output })
    ),
    Effect.catchIf(isInstalledCampaignDomainError, (error) =>
      Effect.as(reportAnsweredFailure(error._tag), toFailure(error))
    )
  );
});

/** An operation input about one campaign or one audience, as sent. */
const isCampaignInput = Schema.is(Schema.Struct({ campaignId: Schema.String }));
const isAudienceInput = Schema.is(Schema.Struct({ audienceId: Schema.String }));

/** Every page that lists or shows what a campaign mutation can change. */
const campaignPages = ({
  input,
}: CampaignOperationCall): readonly AdministrationPath[] => [
  administrationHref("/[locale]/admin/email-campaigns"),
  administrationHref("/[locale]/admin/email-audiences"),
  ...Match.value(input).pipe(
    Match.when(isCampaignInput, ({ campaignId }) => [
      administrationHref("/[locale]/admin/email-campaigns/[campaignId]", {
        campaignId,
      }),
    ]),
    Match.when(isAudienceInput, ({ audienceId }) => [
      administrationHref("/[locale]/admin/email-audiences/[audienceId]", {
        audienceId,
      }),
    ]),
    Match.orElse(() => [])
  ),
];

export const campaignOperationAction = defineAdministrationAction(
  {
    operation: "email-campaigns.admin.run-operation",
    change: (input) =>
      administrationRpcChange("AdminCampaigns.runOperation", input),
    schema: Schema.toStandardSchemaV1(CampaignOperationCall, {
      parseOptions: { errors: "all", onExcessProperty: "error" },
    }),
    // Inputs can hold test recipients' addresses.
    logInput: false,
    failureCopy: emailCampaignsActionFailureCopy,
    capabilities: campaignOperationCapabilities,
    installed: (request, _context, client) =>
      installedOperationResult(request, client),
    unauthorizedResult: administratorRequired,
    revalidates: (request, result) =>
      result._tag === "Success" &&
      campaignOperations[request.operation].kind === "mutation"
        ? campaignPages(request)
        : [],
  },
  operationResult
);
