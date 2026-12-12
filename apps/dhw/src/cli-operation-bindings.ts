import type { WorkspaceAdminCliOperationReference } from "@deskohub/workspace-admin-api";
import type { CapabilityAdapter } from "@deskohub/workspace-ports";
import type * as Cli from "effect/cli";

type AnyCommand = Cli.Command.Command.Any;
type DhwOperationCommand = AnyCommand | readonly [AnyCommand, ...AnyCommand[]];
type BoundLeaf<Binding> =
  Binding extends ReadonlyArray<infer Leaf> ? Leaf : Binding;

type BoundLeaves<Bindings> = BoundLeaf<Bindings[keyof Bindings]>;

export const defineDhwOperationBindings = <
  const Bindings extends CapabilityAdapter<string, DhwOperationCommand>,
>(
  bindings: Bindings
): Bindings => bindings;

/** The mapped leaf commands are the source used to construct the CLI group. */
export const commandLeaves = <
  const Bindings extends Readonly<Record<string, DhwOperationCommand>>,
>(
  bindings: Bindings
): ReadonlyArray<BoundLeaves<Bindings>> =>
  [
    ...new Set(
      Object.values(bindings).flatMap((value) =>
        Array.isArray(value) ? value : [value]
      )
    ),
  ] as ReadonlyArray<BoundLeaves<Bindings>>;

interface DhwCommandGroup {
  readonly command: AnyCommand;
  readonly operations: Readonly<Record<string, DhwOperationCommand>>;
}

type GroupOperations<Groups> = {
  [Group in keyof Groups]: Groups[Group] extends {
    readonly operations: infer Operations;
  }
    ? keyof Operations
    : never;
}[keyof Groups];

type SameOperations<Expected, Registered> = [
  Exclude<Expected, Registered>,
  Exclude<Registered, Expected>,
] extends [never, never]
  ? unknown
  : {
      readonly missing: Exclude<Expected, Registered>;
      readonly unexpected: Exclude<Registered, Expected>;
    };

/** Check the union of the actually registered groups against the business API. */
export const defineDhwAdministrationAdapter = <
  const Groups extends Readonly<Record<string, DhwCommandGroup>>,
>(
  groups: Groups &
    SameOperations<WorkspaceAdminCliOperationReference, GroupOperations<Groups>>
): Groups => groups;
