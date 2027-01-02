import { expect } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposCustomerBillingDetails,
  type DotyposCustomerDetails,
  type DotyposCustomerId,
  DotyposCustomerSchema,
  DotyposRejected,
  DotyposTableIdSchema,
  DotyposTableSchema,
  FindCustomerResult,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { eq } from "drizzle-orm";
import {
  Config,
  ConfigProvider,
  Data,
  Effect,
  Exit,
  Layer,
  Schema,
} from "effect";
import type { RootDatabaseClient } from "../../db/database-client";
import { normalizePostgresConnectionUrl } from "../../db/postgres-connection-url";
import { customerMarketingConsents } from "../../db/schema";
import { authUser } from "../../db/schema/auth";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "../../shared/calendar-resource-config";

export { loginPreviewCustomer } from "../account/auth/preview-customer-session.test-utils";
export { resolveFeatureFlagOverrides } from "../feature-flags/backend/feature-flag-overrides";

interface BookingDatabase {
  readonly db: RootDatabaseClient;
}

export const originalNormalizePostgresConnectionUrl =
  normalizePostgresConnectionUrl.bind(undefined);

export const readConsentWithdrawnAt = async (
  database: BookingDatabase,
  dotyposCustomerId: DotyposCustomerId
) => {
  const [row] = await Effect.runPromise(
    database.db
      .select({ withdrawnAt: customerMarketingConsents.withdrawnAt })
      .from(customerMarketingConsents)
      .where(eq(customerMarketingConsents.dotyposCustomerId, dotyposCustomerId))
  );
  if (!row) {
    throw new Error("Expected seeded marketing consent row.");
  }
  return row.withdrawnAt;
};

export type InMemoryDotyposFixture = ReturnType<typeof makeInMemoryDotypos>;

class UnknownPreviewProviderDeploymentError extends Data.TaggedError(
  "UnknownPreviewProviderDeploymentError"
)<{
  readonly message: string;
}> {}

export const seedPreviewDotyposFixture = (input: {
  readonly cloudId: string;
  readonly tableId: string;
  readonly customer?: {
    readonly id: DotyposCustomerId;
    readonly firstName: string;
    readonly lastName: string;
    readonly email: string;
    readonly phone: string;
  };
}) => {
  const cloudId = DotyposCloudIdSchema.make(input.cloudId);
  const table = Schema.decodeSync(DotyposTableSchema)({
    id: DotyposTableIdSchema.make(input.tableId),
    _cloudId: cloudId,
    display: true,
    enabled: true,
    name: "Synthetic Open Space",
    seats: "4",
    tags: ["cowork:open-space"],
  });
  const customers = input.customer
    ? [
        Schema.decodeSync(DotyposCustomerSchema)({
          id: input.customer.id,
          _cloudId: cloudId,
          firstName: input.customer.firstName,
          lastName: input.customer.lastName,
          email: input.customer.email,
          phone: input.customer.phone,
          points: null,
          flags: "0",
          display: true,
          deleted: false,
        }),
      ]
    : [];
  return {
    ...makeInMemoryDotypos({ customers, tables: [table] }, { cloudId }),
    tableId: table.id,
  };
};

const writeCustomer = (
  directory: InMemoryDotyposFixture,
  operation: "updateCustomerBillingDetails" | "updateCustomerDetails",
  customerId: DotyposCustomerId,
  details: DotyposCustomerBillingDetails | DotyposCustomerDetails
) =>
  Effect.suspend(() => {
    const stored = directory.customers.get(customerId);
    if (!stored) {
      return Effect.fail(
        new DotyposRejected({
          operation,
          request: "customer.version",
          reason: "not-found",
          message: "The in-memory Dotypos holds no such record.",
        })
      );
    }
    const customer =
      operation === "updateCustomerDetails" && "firstName" in details
        ? {
            ...stored,
            firstName: details.firstName,
            lastName: details.lastName,
            email: details.email,
            phone: details.phone ?? stored.phone,
          }
        : stored;
    const updated = {
      ...customer,
      addressLine1: details.addressLine1,
      addressLine2: details.addressLine2,
      city: details.city,
      zip: details.zip,
      country: details.country,
      companyName: details.companyName,
      companyId: details.companyId,
      vatId: details.vatId,
    };
    directory.customers.set(customerId, updated);
    return Effect.succeed(updated);
  });

// Build the fixture for one host only. Check it against the application
// context when the provider is first used, including inside the worker.
export const previewProviders = (
  expected: PreviewProofTarget,
  dotypos: InMemoryDotyposFixture,
  run: string
) => {
  const active = Effect.gen(function* () {
    const deployment = yield* Config.String("WORKSPACE_PREVIEW_DEPLOYMENT_ID");
    const writer = yield* Config.String("WORKSPACE_PREVIEW_DATABASE_ENDPOINT");
    if (
      deployment !== expected.deploymentId ||
      writer !== expected.databaseEndpoint
    ) {
      return yield* new UnknownPreviewProviderDeploymentError({
        message: "Refusing a fixture from another deployment.",
      });
    }
  });
  const forHost = <A, E>(layer: Layer.Layer<A, E>) =>
    Layer.unwrap(Effect.as(active, layer));
  const tag = `preview-pr-${expected.prNumber}-${run}`;
  return {
    // An unlinked customer asking about somebody else's order resolves
    // their own email before the API can decline the request.
    dotypos: forHost(
      DotyposServiceMock({
        ...dotypos.service,
        findCustomer: ({ email }, options) =>
          Effect.sync(() => {
            expect(options?.lookupFields).toEqual(["email"]);
            const matches = [...dotypos.customers.values()].filter(
              (customer) => email && customer.email === email
            );
            const [customer] = matches;
            return customer
              ? FindCustomerResult.Matched({ customer, matches })
              : FindCustomerResult.NotFound({ matches: [] });
          }),
        searchCustomers: (query) =>
          Effect.sync(() => {
            const text = query.trim().toLowerCase();
            return [...dotypos.customers.values()].filter((customer) =>
              [
                customer.firstName,
                customer.lastName,
                customer.companyName,
                customer.email,
              ].some((field) => field?.toLowerCase().includes(text))
            );
          }),
        updateCustomerBillingDetails: (id, details) =>
          writeCustomer(dotypos, "updateCustomerBillingDetails", id, details),
        updateCustomerDetails: (id, details) =>
          writeCustomer(dotypos, "updateCustomerDetails", id, details),
      })
    ),
    calendarResources: forHost(
      Layer.succeed(CalendarResourceConfig, {
        workspaceLimitationsCalendarId:
          workspaceLimitationsCalendarIdSchema.make(`${tag}-limitations`),
        salesCalendarId: salesCalendarIdSchema.make(`${tag}-sales`),
      })
    ),
    calendar: forHost(
      GoogleCalendarServiceMock({ listEvents: () => Effect.succeed([]) })
    ),
  };
};

export type PreviewProviders = ReturnType<typeof previewProviders>;

export const expectForeignProvidersRefused = async (
  providers: PreviewProviders,
  sibling: PreviewProofTarget
) => {
  const settings = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      WORKSPACE_PREVIEW_DEPLOYMENT_ID: sibling.deploymentId,
      WORKSPACE_PREVIEW_DATABASE_ENDPOINT: sibling.databaseEndpoint,
    })
  );
  const expectRefused = async <A, E>(layer: Layer.Layer<A, E>) => {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Layer.build(layer)).pipe(Effect.provide(settings))
    );
    expect(Exit.isFailure(exit)).toBe(true);
  };
  await expectRefused(providers.dotypos);
  await expectRefused(providers.calendarResources);
  await expectRefused(providers.calendar);
};

export const readUserLocalePreference = async (
  database: BookingDatabase,
  accountId: CustomerAccountId
) => {
  const [row] = await Effect.runPromise(
    database.db
      .select({ locale: authUser.locale })
      .from(authUser)
      .where(eq(authUser.id, accountId))
  );
  if (!row) {
    throw new Error("Expected synthetic customer user row.");
  }
  return row.locale;
};
