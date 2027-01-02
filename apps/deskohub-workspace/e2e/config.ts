import { dotyposApiTimeoutDefaultMilliseconds } from "@deskohub/dotypos/api-timeout";
import { postHogFeatureFlagSnapshot } from "@deskohub/workspace-domain/features/feature-flags/generated/flag-snapshot";
import { immutableWorkspaceDeploymentHost } from "../../../.github/actions/workspace-backend-preview/workspace-deployment-host.mjs";
import type { E2EEnvironment } from "./e2e-env";
import { addDatabaseUrlRedactions, addRedaction } from "./redaction";
import { assert, parseUrl } from "./runtime";
import { workspaceE2ETimeouts } from "./timeouts";

/** Read from the flag snapshot, independently of the rendered Billing page. */
export const expectsSavedPaymentMethods = (): boolean =>
  postHogFeatureFlagSnapshot.constantValues.saved_payment_methods ?? false;

/**
 * Read from the flag snapshot, independently of the reservation's page. Once
 * the release is in the snapshot, a page that offers no withdrawal is a
 * failure and not a preview with the feature off.
 */
export const expectsOnlineWithdrawal = (): boolean =>
  postHogFeatureFlagSnapshot.constantValues.online_withdrawal ?? false;

export const getConfig = (environment: E2EEnvironment) => {
  const target = parseWorkspaceE2EBaseUrl(environment.WORKSPACE_E2E_BASE_URL);
  const bypassSecret = environment.VERCEL_AUTOMATION_BYPASS_SECRET;

  const vercelToken = environment.WORKSPACE_E2E_VERCEL_TOKEN;
  const vercelProjectId = environment.WORKSPACE_E2E_VERCEL_PROJECT;

  addRedaction(bypassSecret);
  addRedaction(vercelToken);

  return {
    ...target,
    bypassSecret,
    /** Reads the preview's runtime logs, where the runner may do so. */
    previewLogs:
      vercelToken && vercelProjectId
        ? { ...target, vercelProjectId, vercelToken }
        : undefined,
    paymentProvider: environment.WORKSPACE_E2E_PAYMENT_PROVIDER,
    timeouts: workspaceE2ETimeouts,
  };
};

/**
 * Whether `value` is an immutable Workspace deployment origin, the only
 * target that may receive the Vercel protection bypass secret.
 */
export const isWorkspaceDeploymentOrigin = (value: string) => {
  const url = parseUrl(value);
  return (
    url !== undefined &&
    url.protocol === "https:" &&
    immutableWorkspaceDeploymentHost.test(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port
  );
};

export const parseWorkspaceE2EBaseUrl = (value: string | undefined) => {
  assert(value, "WORKSPACE_E2E_BASE_URL is required for workspace e2e");
  const url = parseUrl(value);
  assert(url, "WORKSPACE_E2E_BASE_URL must be a valid URL");
  assert(url.protocol === "https:", "WORKSPACE_E2E_BASE_URL must use HTTPS");
  assert(
    url.hostname.endsWith(".vercel.app"),
    "WORKSPACE_E2E_BASE_URL must use a Vercel deployment host"
  );
  assert(
    !url.hostname.includes("-git-"),
    "WORKSPACE_E2E_BASE_URL must be an immutable deployment URL, not a branch alias"
  );
  assert(
    immutableWorkspaceDeploymentHost.test(url.hostname),
    "WORKSPACE_E2E_BASE_URL must be an immutable Vercel deployment URL"
  );
  assert(
    !url.username && !url.password && !url.port,
    "WORKSPACE_E2E_BASE_URL must not contain credentials or a custom port"
  );
  assert(
    url.pathname === "/" && !url.search && !url.hash,
    "WORKSPACE_E2E_BASE_URL must be an origin without a path, query, or hash"
  );

  return {
    baseUrl: url.origin,
    expectedHost: url.host,
  };
};

export const getDatasourceConfig = (environment: E2EEnvironment) => {
  const databaseUrl = environment.DATABASE_URL;
  const databaseUrlUnpooled = environment.WORKSPACE_E2E_DATABASE_URL_UNPOOLED;
  [databaseUrl, databaseUrlUnpooled].forEach(addDatabaseUrlRedactions);
  [
    environment.DOTYPOS_API_URL,
    environment.DOTYPOS_BRANCH_ID,
    environment.DOTYPOS_CLIENT_ID,
    environment.DOTYPOS_CLIENT_SECRET,
    environment.DOTYPOS_CLOUD_ID,
    environment.DOTYPOS_EMPLOYEE_ID,
    environment.DOTYPOS_REFRESH_TOKEN,
    environment.NEXI_API_ORIGIN,
    environment.WORKSPACE_E2E_DATABASE_ALLOWLIST,
  ].forEach((value) => {
    addRedaction(value);
  });

  return {
    databaseUrl,
    databaseUrlUnpooled,
    fixtureCapacityTarget: {
      baseUrl: environment.WORKSPACE_E2E_BASE_URL,
      targetSha: environment.TARGET_SHA,
      githubRunId: environment.GITHUB_RUN_ID,
      githubRunAttempt: environment.GITHUB_RUN_ATTEMPT,
    },
    dotypos: {
      apiTimeout: dotyposApiTimeoutDefaultMilliseconds,
      apiUrl: environment.DOTYPOS_API_URL,
      branchId: environment.DOTYPOS_BRANCH_ID,
      clientId: environment.DOTYPOS_CLIENT_ID,
      clientSecret: environment.DOTYPOS_CLIENT_SECRET,
      cloudId: environment.DOTYPOS_CLOUD_ID,
      employeeId: environment.DOTYPOS_EMPLOYEE_ID,
      refreshToken: environment.DOTYPOS_REFRESH_TOKEN,
    },
    expectedCurrency: "CZK",
    nexiApiOrigin: environment.NEXI_API_ORIGIN,
    timeouts: workspaceE2ETimeouts,
  };
};

export const assertNexiSandbox = (origin: string) =>
  assert(
    parseUrl(origin)?.hostname === "xpaysandbox.nexigroup.com",
    "NEXI_API_ORIGIN must point at Nexi sandbox for workspace checkout e2e"
  );

export type WorkspaceE2EConfig = ReturnType<typeof getConfig>;
export type DatasourceConfig = ReturnType<typeof getDatasourceConfig>;
