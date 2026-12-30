export const dotyposEnvironment = {
  DOTYPOS_API_URL: "https://dotypos.test.invalid/v2",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "client-secret",
  DOTYPOS_CLOUD_ID: "2",
  DOTYPOS_EMPLOYEE_ID: "3",
  DOTYPOS_REFRESH_TOKEN: "refresh-token",
};

export const disabledDotyposFailure = {
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message:
      'Preview external provider "dotypos" is disabled for this runtime.',
  },
};
