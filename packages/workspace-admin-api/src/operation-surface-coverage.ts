import type { WorkspaceAdminOperationReference } from "./workspace-admin-http-api";

/**
 * These five endpoints implement the CLI's authentication bootstrap. They
 * are intentionally outside the staff business-operation port and are not
 * exposed as administration MCP tools.
 */
export const workspaceAdminBootstrapOperationReferences = [
  "cli.getInfo",
  "cli.startAuthentication",
  "cli.getAuthenticationStatus",
  "cli.exchangeGrant",
  "cli.getCurrentSession",
] as const satisfies ReadonlyArray<
  Extract<WorkspaceAdminOperationReference, `cli.${string}`>
>;

type BootstrapReference =
  (typeof workspaceAdminBootstrapOperationReferences)[number];

type UnclassifiedCliOperation = Exclude<
  Extract<WorkspaceAdminOperationReference, `cli.${string}`>,
  BootstrapReference
>;

type NoUnclassifiedCliOperation<Value extends never> = Value;
type AllCliBootstrapOperationsAreClassified =
  NoUnclassifiedCliOperation<UnclassifiedCliOperation>;

/**
 * Every business endpoint must have a command and is derived into an MCP
 * tool from its operation annotation. Adding an API endpoint therefore makes
 * the command adapter incomplete until a real CLI command is bound.
 */
export type WorkspaceAdminCliOperationReference = Exclude<
  WorkspaceAdminOperationReference,
  BootstrapReference
>;

export type WorkspaceAdminBootstrapCoverage =
  AllCliBootstrapOperationsAreClassified;
