/** Runs from the Workspace app directory. The cleanup needs server-only modules. */
export const unlimitedPassCleanupCommand = [
  "bun",
  "--no-orphans",
  "--no-env-file",
  "--conditions=react-server",
  "e2e/playwright-checkout/unlimited-pass-cleanup.ts",
] as const;
