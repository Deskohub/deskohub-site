import { createHash } from "node:crypto";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  type DotyposCustomer,
  type DotyposCustomerId,
  type DotyposOperation,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { DatabasePool } from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import type { WorkspaceReservationRow } from "../../db/schema";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "../../shared/calendar-resource-config";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";

const keyMaterial = (seed: string) =>
  `v1:${createHash("sha256").update(seed).digest("base64url")}`;

export interface PreviewReservationHostSpec {
  readonly label: string;
  readonly prNumber: number;
  readonly reservedFrom: string;
  readonly reservedUntil: string;
  readonly customerEmail?: string;
  readonly extraCustomers?: ReadonlyArray<{
    readonly id: DotyposCustomerId;
    readonly email: string;
  }>;
  readonly previewProviders?: "configured" | "dotypos-omitted" | "absent";
  readonly includeStatusProviders?: boolean;
  readonly includePayStateKeys?: boolean;
  readonly extraSettings?: Readonly<Record<string, string | undefined>>;
}

export const previewReservationHost = (
  database: {
    readonly databasePool: DatabasePool;
    readonly layer: Layer.Layer<WorkspaceDatabase>;
  },
  spec: PreviewReservationHostSpec,
  {
    author,
    reservation,
  }: {
    readonly author: {
      readonly accountId: CustomerAccountId;
      readonly email: string;
    };
    readonly reservation: WorkspaceReservationRow;
  }
) => {
  const { dotyposCustomerId: customerId, dotyposReservationId } = reservation;
  if (!dotyposReservationId)
    throw new Error("A confirmed reservation needs a Dotypos booking");
  const suffix = crypto.randomUUID();
  const tableId = DotyposTableIdSchema.make(`table-${spec.label}-${suffix}`);
  const branchId = DotyposBranchIdSchema.make(`branch-${spec.label}`);
  const cloudId = DotyposCloudIdSchema.make(`cloud-${spec.label}`);
  const reservedFrom = Temporal.Instant.from(spec.reservedFrom);
  const reservedUntil = Temporal.Instant.from(spec.reservedUntil);
  const customerMap = new Map<DotyposCustomerId, DotyposCustomer>([
    [
      customerId,
      {
        id: customerId,
        _cloudId: cloudId,
        firstName: "Synthetic",
        lastName: spec.label,
        email: spec.customerEmail ?? author.email,
        phone: "+420123456789",
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      },
    ],
  ]);
  for (const extra of spec.extraCustomers ?? []) {
    customerMap.set(extra.id, {
      id: extra.id,
      _cloudId: cloudId,
      firstName: "Synthetic",
      lastName: `${spec.label}-extra`,
      email: extra.email,
      phone: "+420123456780",
      points: null,
      flags: "0",
      display: true,
      deleted: false,
    });
  }

  const dotyposOperations: DotyposOperation[] = [];
  const inMemoryDotypos = makeInMemoryDotypos(
    {
      tables: [
        {
          id: tableId,
          _cloudId: cloudId,
          name: `Open Space ${spec.label}`,
          seats: "4",
          display: true,
          enabled: true,
        },
      ],
      customers: [...customerMap.values()],
      reservations: [
        {
          id: dotyposReservationId,
          _branchId: branchId,
          _cloudId: cloudId,
          _customerId: customerId,
          _tableId: tableId,
          startDate: reservedFrom.toString(),
          endDate: reservedUntil.toString(),
          status: "CONFIRMED",
          seats: "1",
          note: `orderId:${reservation.id}`,
        },
      ],
    },
    {
      cloudId,
      branchId,
      onRequest: (request) =>
        Effect.sync(() => {
          dotyposOperations.push(request.operation);
        }),
    }
  );

  const builds = { dotypos: 0, calendarResources: 0, calendar: 0 };
  const findCustomerCalls: string[] = [];
  const dotyposLayer = Layer.effect(
    DotyposService,
    Effect.sync(() => {
      builds.dotypos += 1;
      return {
        ...inMemoryDotypos.service,
        findCustomer: (input) =>
          Effect.sync(() => {
            dotyposOperations.push("findCustomer");
            const email = input.email?.trim().toLowerCase() ?? "";
            findCustomerCalls.push(email);
            const matched = [...customerMap.values()].filter(
              (customer) =>
                (customer.email?.trim().toLowerCase() ?? "") === email
            );
            const [first] = matched;
            return first && matched.length === 1
              ? { _tag: "Matched" as const, customer: first, matches: [first] }
              : { _tag: "NotFound" as const, matches: [] as const };
          }),
      };
    })
  );
  const calendarResourcesLayer = Layer.effect(
    CalendarResourceConfig,
    Effect.sync(() => {
      builds.calendarResources += 1;
      return {
        workspaceLimitationsCalendarId:
          workspaceLimitationsCalendarIdSchema.make(`${spec.label}-limits`),
        salesCalendarId: salesCalendarIdSchema.make(`${spec.label}-sales`),
      };
    })
  );
  const calendarLayer = Layer.unwrap(
    Effect.sync(() => {
      builds.calendar += 1;
      return GoogleCalendarServiceMock({
        listEvents: () => Effect.succeed([]),
      });
    })
  );

  const realLock = WorkspaceDatabaseAdvisoryLock.makeLayer(
    database.databasePool
  );
  const lockCalls: Array<readonly [string, string]> = [];
  const advisoryLockLayer = Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(WorkspaceDatabaseAdvisoryLock, (lock) =>
      WorkspaceDatabaseAdvisoryLock.of({
        withTransactionPermit: (effect) => lock.withTransactionPermit(effect),
        withLock: (key, effect) =>
          Effect.sync(() => {
            lockCalls.push(key);
          }).pipe(Effect.andThen(lock.withLock(key, effect))),
        withLocks: (keys, effect) =>
          Effect.sync(() => {
            lockCalls.push(...keys);
          }).pipe(Effect.andThen(lock.withLocks(keys, effect))),
      })
    )
  ).pipe(Layer.provide(realLock));

  const reviewAccountsLayer = ReviewAccounts.Default.pipe(
    Layer.provide(database.layer)
  );

  const runtime = runtimeFor(spec.prNumber, "api");
  const binding = bindingFor(runtime);
  const origin = `https://deskohub-synthetic-${spec.prNumber}.vercel.app`;
  const providerMode = spec.previewProviders ?? "configured";
  const includeStatusProviders = spec.includeStatusProviders ?? true;
  const includePayStateKeys = spec.includePayStateKeys ?? true;

  const configLayer = configured({
    ...(providerMode === "absent"
      ? { WORKSPACE_DEPLOYMENT_STAGE: "development" }
      : {
          ...runtimeSettingsFor(runtime),
          WORKSPACE_DEPLOYMENT_STAGE: "preview",
        }),
    ...(includePayStateKeys && {
      CHECKOUT_PAY_STATE_KEYS: keyMaterial(`status-pay-${spec.prNumber}`),
      ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "SYNTHETIC_V1",
      ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_SYNTHETIC_V1: keyMaterial(
        `status-accounting-${spec.prNumber}`
      ),
    }),
    WORKSPACE_PUBLIC_ORIGIN: origin,
    ...spec.extraSettings,
  });

  const providersLayer =
    providerMode === "absent"
      ? Layer.empty
      : previewExternalProviders({
          binding,
          role: "api",
          ...(providerMode === "configured" && { dotypos: dotyposLayer }),
          ...(includeStatusProviders && {
            checkoutPayment: "mock" as const,
            calendarResources: calendarResourcesLayer,
            calendar: calendarLayer,
          }),
        });

  const requestScope = Layer.mergeAll(providersLayer, configLayer);
  const processLayer = Layer.mergeAll(
    database.layer,
    advisoryLockLayer,
    reviewAccountsLayer,
    StandaloneBackendHost.pipe(Layer.provide(requestScope))
  );

  return {
    origin,
    orderId: reservation.id,
    author,
    customerId,
    reservedFrom,
    reservedUntil,
    processLayer,
    configLayer,
    providersLayer,
    requestScope,
    lockCalls,
    builds,
    findCustomerCalls,
    dotyposOperations,
  };
};
