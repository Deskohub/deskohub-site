import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import type {
  CustomerBookingCatalogLayers,
  CustomerBookingCheckoutLayers,
} from "./customer-booking-request-layers";

type IsExactly<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;
type AssertTrue<Value extends true> = Value;

type ContainerLayers =
  typeof import("./customer-booking-container-layers").CustomerBookingContainerLayers;

/** The container's backend provides exactly these. */
export type ContainerLayersNeedOnlyTheBackend = AssertTrue<
  IsExactly<
    Layer.Services<ContainerLayers>,
    WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock | ReviewAccounts
  >
>;
export type ContainerLayersCannotFail = AssertTrue<
  IsExactly<Layer.Error<ContainerLayers>, never>
>;
export type ContainerLayersProvideTheBookingLayers = AssertTrue<
  IsExactly<
    Layer.Success<ContainerLayers>,
    CustomerBookingCatalogLayers | CustomerBookingCheckoutLayers
  >
>;

const providerVariables = [
  "DATABASE_URL",
  "DOTYPOS_API_URL",
  "DOTYPOS_BRANCH_ID",
  "DOTYPOS_CLIENT_ID",
  "DOTYPOS_CLIENT_SECRET",
  "DOTYPOS_CLOUD_ID",
  "DOTYPOS_EMPLOYEE_ID",
  "DOTYPOS_REFRESH_TOKEN",
  "GOOGLE_CALENDAR_PRIVATE_KEY",
  "GOOGLE_CALENDAR_SALES_ID",
  "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
  "NEXI_API_ORIGIN",
  "WORKSPACE_PUBLIC_ORIGIN",
  "WORKSPACE_TASKS_PROJECT_ID",
  "WORKSPACE_TASKS_LOCATION",
  "WORKSPACE_TASKS_AUDIENCE",
  "WORKSPACE_TASKS_INVOKER_EMAIL",
  "CHECKOUT_PAY_STATE_KEYS",
  "SEALED_STATE_SECRET",
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  savedEnv.clear();
  for (const name of providerVariables) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("CustomerBookingContainerLayers", () => {
  test("imports without provider configuration", async () => {
    const { CustomerBookingContainerLayers } = await import(
      "./customer-booking-container-layers"
    );
    expect(Layer.isLayer(CustomerBookingContainerLayers)).toBe(true);
  });
});
