import { expect, test } from "bun:test";
import { Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import type { CheckoutStatusService } from "./backend/checkout/checkout-status.service";
import {
  ContainerCheckoutStatus,
  type ContainerCheckoutStatusRequirements,
} from "./checkout-status-container";

type Allowed =
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | ReviewAccounts;

const onlyAllowed: [ContainerCheckoutStatusRequirements] extends [Allowed]
  ? true
  : false = true;

test("importing the container status layer builds nothing", () => {
  expect(onlyAllowed).toBe(true);
  expect(Layer.isLayer(ContainerCheckoutStatus)).toBe(true);
  const provided: Layer.Layer<CheckoutStatusService, unknown, unknown> =
    ContainerCheckoutStatus;
  expect(provided).toBe(ContainerCheckoutStatus);
});
