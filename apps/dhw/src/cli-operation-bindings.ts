import type { WorkspaceAdminCliOperationReference } from "@deskohub/workspace-admin-api";
import type { CapabilityAdapter } from "@deskohub/workspace-ports";
import { Command } from "effect/cli";

type AnyCommand = Command.Command.Any;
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
const commandLeaves = <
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

type Leaves = Readonly<Record<string, DhwOperationCommand>>;
const registered = Symbol("registered operations");

interface CommandGroup {
  readonly command: AnyCommand;
  readonly [registered]: {
    readonly leaves: Leaves;
    readonly children: readonly CommandGroup[];
  };
}

/** The same children construct the runnable command and its inferred operation union. */
export const commandGroup = <
  const Name extends string,
  const Bindings extends Leaves,
  const Children extends readonly CommandGroup[],
>(
  name: Name,
  description: string,
  leaves: Bindings,
  ...children: Children
) => {
  const commands = children.map(
    (child): Children[number]["command"] => child.command
  );
  return {
    command: Command.make(name).pipe(
      Command.withDescription(description),
      Command.withSubcommands([...commandLeaves(leaves), ...commands])
    ),
    [registered]: { leaves, children },
  };
};

type Operations<Group> = Group extends CommandGroup
  ?
      | keyof Group[typeof registered]["leaves"]
      | Operations<Group[typeof registered]["children"][number]>
  : never;

type SameOperations<Expected, Registered> = [
  Exclude<Expected, Registered>,
  Exclude<Registered, Expected>,
] extends [never, never]
  ? unknown
  : {
      readonly missing: Exclude<Expected, Registered>;
      readonly unexpected: Exclude<Registered, Expected>;
    };

/** Only registered leaves and descendants count towards staff coverage. */
export const defineDhwAdministrationAdapter = <
  const Root extends Leaves,
  const Groups extends readonly CommandGroup[],
>(
  root: Root,
  ...groups: Groups &
    SameOperations<
      WorkspaceAdminCliOperationReference,
      keyof Root | Operations<Groups[number]>
    >
) => {
  const commandBindings = (group: CommandGroup): ReadonlyArray<Leaves> => {
    const registration = group[registered];
    return [
      registration.leaves,
      ...registration.children.flatMap(commandBindings),
    ];
  };
  const operationCommands = new Map<string, DhwOperationCommand>();
  for (const bindings of [root, ...groups.flatMap(commandBindings)]) {
    for (const [reference, command] of Object.entries(bindings)) {
      operationCommands.set(reference, command);
    }
  }

  return {
    root,
    commands: [
      ...commandLeaves(root),
      ...groups.map((group): Groups[number]["command"] => group.command),
    ],
    operationCommands,
  };
};
