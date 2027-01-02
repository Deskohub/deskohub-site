import "server-only";

import type {
  CampaignOperationName,
  CampaignOperations as CampaignOperationRegistry,
  OperationInput,
} from "@deskohub/workspace-admin-api";
import { calendarExpressionPhrasingLayer } from "@deskohub/workspace-backend/features/email-campaigns/backend/calendar-expression-phrasing";
import { Effect, Layer } from "effect";
import { WebsiteFeatureFlagSources } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { administrationTransportLayer } from "@/shared/rpc/administration-transport.server";
import { CampaignOperations } from "../backend/campaign-operations.service";
import { OperationRequestLedger } from "../backend/operation-request-ledger.service";
import { remoteCampaignOperations } from "./campaign-operations-transport.server";

/**
 * What an admin page or action needs to run campaign operations as the
 * administrator it authorized: the port here, or the backend's through
 * `WORKSPACE_ADMIN_TRANSPORT`.
 */
export const campaignOperationCapabilities = administrationTransportLayer(
  Layer.mergeAll(
    CampaignOperations.Live.pipe(
      Layer.provide(calendarExpressionPhrasingLayer),
      Layer.provide(SharedAvailabilityInventoryLive),
      Layer.provide(WebsiteFeatureFlagSources)
    ),
    OperationRequestLedger.unscoped
  ),
  remoteCampaignOperations
);

/** One campaign operation through the port, inside a page load. */
export const invokeCampaignOperation = <Name extends CampaignOperationName>(
  name: Name,
  input: OperationInput<CampaignOperationRegistry[Name]>
) =>
  CampaignOperations.pipe(
    Effect.flatMap((operations) => operations.invoke(name, input))
  );
