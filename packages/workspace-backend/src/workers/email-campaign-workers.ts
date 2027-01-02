import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { AdministrationCustomerReads } from "../features/administration/administration-customer-reads.service";
import { DiscountAdministration } from "../features/discounts/admin/discount-administration.service";
import { AutomationPlanner } from "../features/email-campaigns/automation/backend/automation-planner.service";
import { AutomationUnitProcessor } from "../features/email-campaigns/automation/backend/automation-unit-processor.service";
import { CampaignDeliveryService } from "../features/email-campaigns/backend/campaign-delivery.service";
import {
  CustomerActivityReads,
  deliveryCustomerValueSource,
} from "../features/emails/values/customer/customer-value-source.service";
import {
  StandaloneFeatureFlagSourcesLayer,
  StandaloneHostFeatureFlagSources,
} from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { AdvisoryAvailabilityInventory } from "../features/reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import { ConfiguredCloudTasksPublisher } from "../shared/backend/queue/configured-cloud-tasks-publisher";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../shared/container-calendar";
import { ContainerDotypos } from "../shared/container-dotypos";

const calendar = Layer.merge(
  ContainerCalendarResources,
  ContainerGoogleCalendar
);

/** The administrator-free customer activity reads a delivery renders from. */
const customerActivityReads = Layer.effect(
  CustomerActivityReads,
  Effect.map(AdministrationCustomerReads, ({ loadCustomerActivityStrict }) => ({
    loadCustomerActivityStrict,
  }))
).pipe(Layer.provide(AdministrationCustomerReads.Default));

/**
 * Customer values for queue and cron deliveries, read from the worker's
 * database and Dotypos.
 */
const deliveryCustomerValues = deliveryCustomerValueSource.pipe(
  Layer.provide(
    Layer.mergeAll(DiscountAdministration.Default, customerActivityReads)
  ),
  Layer.provide(Layer.mergeAll(WorkspaceDatabase.Default, calendar)),
  Layer.provide(ContainerDotypos)
);

/**
 * Availability read straight from Dotypos, Google Calendar and the database:
 * the worker is the backend, so it never reads the Vercel deployment's shared
 * inventory cache.
 */
const availabilityInventory = AdvisoryAvailabilityInventory.Provider.pipe(
  Layer.provide(
    GoogleCalendarWorkspaceLimitationsService.Default.pipe(
      Layer.provide(calendar)
    )
  ),
  Layer.provide(Layer.merge(WorkspaceDatabase.Default, ContainerDotypos))
);

/** An unattended run has no host, so it reads the process's own sources. */
const unattendedFeatureFlags = Layer.merge(
  StandaloneHostFeatureFlagSources,
  StandaloneFeatureFlagSourcesLayer
);

const automationDependencies = Layer.mergeAll(
  deliveryCustomerValues,
  availabilityInventory,
  ConfiguredCloudTasksPublisher
);

/**
 * The automation planner over the worker's database, Dotypos, Google Calendar,
 * Cloud Tasks and the standalone PostHog flag sources. Every provider reads its
 * configuration when the layer is built, so build it per run.
 */
export const AutomationPlannerWorkerLive = AutomationPlanner.Live.pipe(
  Layer.provide(automationDependencies),
  Layer.provide(unattendedFeatureFlags)
);

/** The automation unit processor, wired like the planner; build it per task. */
export const AutomationUnitProcessorWorkerLive =
  AutomationUnitProcessor.Live.pipe(
    Layer.provide(automationDependencies),
    Layer.provide(unattendedFeatureFlags)
  );

/** Campaign delivery over the worker's providers; build it per task. */
export const CampaignDeliveryWorkerLive = CampaignDeliveryService.Live.pipe(
  Layer.provide(deliveryCustomerValues),
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);
