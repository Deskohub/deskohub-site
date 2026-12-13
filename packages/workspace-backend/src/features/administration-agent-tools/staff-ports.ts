import {
  bindActions,
  staffApiReference,
  staffHandoffs,
} from "@deskohub/workspace-ports";
import {
  administrationOperationAgentCalls,
  administrationOperationTools,
  makeAdministrationAgentTools,
  staffWorkflowTool,
} from "./administration-agent-tools";

/** Both authorization and the capability bindings consume the same registered tools. */
const registeredTools = {
  direct: makeAdministrationAgentTools(administrationOperationTools),
  workflows: [staffWorkflowTool],
} as const;

export const staffRegistration = {
  tools: Object.values(registeredTools).flat(),
  bindings: bindActions(
    staffHandoffs,
    (_capability, operation) =>
      administrationOperationAgentCalls.get(staffApiReference(operation)) ??
      registeredTools.workflows[0].call
  ),
};
export type StaffBindings = typeof staffRegistration.bindings;
