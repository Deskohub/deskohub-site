import assert from "node:assert/strict";
import {
  DotyposBranchIdSchema,
  DotyposClientIdSchema,
  DotyposCloudIdSchema,
  DotyposEmployeeIdSchema,
} from "@deskohub/dotypos";
import type { DatasourceConfig } from "../config";
import { validE2ERuntimeEnvironment } from "../e2e-env.test-fixture";
import { workspaceE2ETimeouts } from "../timeouts";

export const makeLocalDotyposConfig = (
  port: number | undefined
): DatasourceConfig => {
  assert(port, "expected a local Dotypos server port");
  return {
    databaseUrl: "postgres://localhost/fake",
    databaseUrlUnpooled: "postgres://localhost/fake",
    dotypos: {
      apiTimeout: 1_000,
      apiUrl: `http://127.0.0.1:${port}`,
      branchId: DotyposBranchIdSchema.make("11111111"),
      clientId: DotyposClientIdSchema.make("e2e-client"),
      clientSecret: "e2e-client-secret",
      cloudId: DotyposCloudIdSchema.make("cloud-id"),
      employeeId: DotyposEmployeeIdSchema.make("22222222"),
      refreshToken: "e2e-refresh-token",
    },
    fixtureCapacityTarget: {
      baseUrl: validE2ERuntimeEnvironment.WORKSPACE_E2E_BASE_URL,
      githubRunAttempt: undefined,
      githubRunId: undefined,
      targetSha: undefined,
    },
    expectedCurrency: "CZK",
    nexiApiOrigin: "https://xpaysandbox.nexigroup.com",
    timeouts: workspaceE2ETimeouts,
  };
};
