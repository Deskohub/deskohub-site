/**
 * The one rule for where test payments can exist: a preview or the sandbox.
 * Production, development and a stage nobody named take real payments only.
 */
export const isTestPaymentStage = (stage: string) =>
  stage === "preview" || stage === "sandbox";

/** The website also needs the bypass its own preview is protected with. */
export const allowsMockPaymentProvider = (environment: {
  readonly VERCEL_ENV: string;
  readonly VERCEL_AUTOMATION_BYPASS_SECRET?: string | undefined;
}) =>
  isTestPaymentStage(environment.VERCEL_ENV) &&
  !!environment.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
