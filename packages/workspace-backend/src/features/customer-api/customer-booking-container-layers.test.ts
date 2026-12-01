import { describe, expect, test } from "bun:test";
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
  "DOTYPOS_CLOUD_ID",
  "DOTYPOS_REFRESH_TOKEN",
  "NEXI_API_ORIGIN",
  "WORKSPACE_PUBLIC_ORIGIN",
  "WORKSPACE_TASKS_PROJECT_ID",
  "SEALED_STATE_SECRET",
];

describe("CustomerBookingContainerLayers", () => {
  test("imports without provider configuration", async () => {
    for (const name of providerVariables) delete process.env[name];
    const { CustomerBookingContainerLayers } = await import(
      "./customer-booking-container-layers"
    );
    expect(Layer.isLayer(CustomerBookingContainerLayers)).toBe(true);
  });
});
