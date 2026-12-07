import type { Effect } from "effect";

export type RunAuthEffect = (
  operation: string,
  options: { readonly boundary: "route" | "task" }
) => <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

export type RunAuthEffectOrElse = <B>(
  operation: string,
  options: {
    readonly boundary: "route" | "task";
    readonly failureCode: string;
    readonly orElse: (cause: unknown) => B;
  }
) => <A, E>(effect: Effect.Effect<A, E>) => Promise<A | B>;
