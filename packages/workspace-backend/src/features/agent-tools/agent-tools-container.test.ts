import { expect, test } from "bun:test";
import { Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import type { ContainerAuthGateway } from "../account/auth/container-auth";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import type { AgentToolViewDocuments } from "./agent-tool-view";
import { AgentToolsGatewayContainer } from "./agent-tools-container";

/** What the container's process provides; providers build per request. */
type Allowed =
  | ContainerAuthGateway
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | ReviewAccounts
  | AgentToolViewDocuments;

const onlyAllowed: [Layer.Services<typeof AgentToolsGatewayContainer>] extends [
  Allowed,
]
  ? true
  : false = true;

test("importing the agent tools gateway builds nothing", () => {
  expect(onlyAllowed).toBe(true);
  expect(Layer.isLayer(AgentToolsGatewayContainer)).toBe(true);
});
