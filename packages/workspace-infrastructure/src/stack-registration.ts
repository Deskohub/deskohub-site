import { Providers } from "@alchemy.run/gcp";
import type { ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * The providers a declaration names. Registration only looks them up on
 * deploy, so the collection is empty.
 */
export const unboundProviders = Layer.succeed(Providers, {
  kind: "ProviderCollection",
  get: () => undefined,
  providers: {},
});

/** The resources a declaration registered, by logical ID. */
export type StackRegistration = Record<string, ResourceLike>;

/** A declaration that needs only its stack and the provider collection. */
export type StackDeclaration<A, E> = Effect.Effect<
  A,
  E,
  Stack | Layer.Success<typeof unboundProviders>
>;

/**
 * Registers a declaration into a fresh in-memory stack with the given name
 * and stage. Registration runs the real beta.87 constructors (and their
 * logical-ID checks) without providers, state or credentials; it plans and
 * applies nothing.
 */
export const registerStackDeclaration = async <A, E>(
  declaration: StackDeclaration<A, E>,
  { name, stage }: { readonly name: string; readonly stage: string }
) => {
  const resources: StackRegistration = {};
  const registration = declaration.pipe(
    Effect.provide(unboundProviders),
    Effect.provideService(Stack, {
      name,
      stage,
      resources,
      bindings: {},
      actions: {},
    })
  );
  const exit = await Effect.runPromiseExit(registration);
  return { exit, resources };
};
