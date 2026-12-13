import {
  bindActions,
  staffApiReference,
  staffHandoffs,
} from "@deskohub/workspace-ports";
import {
  administrationToolsByReference,
  staffWorkflowTool,
} from "./administration-agent-tools";

/** Both authorization and the capability bindings consume the same registered tools. */
const registeredTools = {
  direct: administrationToolsByReference,
  workflows: [staffWorkflowTool],
} as const;

export const staffRegistration = {
  tools: Object.values(registeredTools).flatMap((group) =>
    Array.from(group.values())
  ),
  bindings: bindActions(
    staffHandoffs,
    (_capability, operation) =>
      registeredTools.direct.get(staffApiReference(operation))?.call ??
      registeredTools.workflows[0].call
  ),
};
export type StaffBindings = typeof staffRegistration.bindings;
