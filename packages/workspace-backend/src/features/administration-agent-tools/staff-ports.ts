import {
  bindActions,
  staffApiReference,
  staffHandoffs,
} from "@deskohub/workspace-ports";
import {
  administrationOperationAgentCalls,
  staffWorkflowTool,
} from "./administration-agent-tools";

const handoffAction = staffWorkflowTool.call;

/** Existing API handlers are reused; the browser tool covers RPC-only workflows. */
export const staffActions = bindActions(
  staffHandoffs,
  (_capability, operation) =>
    administrationOperationAgentCalls.get(staffApiReference(operation)) ??
    handoffAction
);

export type StaffBindings = typeof staffActions;
