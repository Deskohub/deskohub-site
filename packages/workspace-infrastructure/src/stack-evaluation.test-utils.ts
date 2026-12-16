import {
  registerStackDeclaration,
  type StackDeclaration,
} from "./stack-registration";

/** Evaluate a declaration against an empty in-memory test stack. */
export const evaluate = <A, E>(
  declaration: StackDeclaration<A, E>,
  { name = "DeskohubWorkspaceTest", stage = "sandbox" } = {}
) => registerStackDeclaration(declaration, { name, stage });
