import "server-only";

import { Effect, Layer } from "effect";
import { readDeploymentSecrets } from "@/env";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";

/** A named secret as the Secrets page lists it. */
export type SecretEntry =
  | { readonly name: string; readonly state: "set"; readonly value: string }
  | { readonly name: string; readonly state: "empty" | "unset" };

const toSecretEntry = (
  name: string,
  value: string | undefined
): SecretEntry => {
  if (value === undefined) return { name, state: "unset" };
  if (value.trim() === "") return { name, state: "empty" };
  return { name, state: "set", value };
};

export const toSecretEntries = (
  secrets: Readonly<Record<string, string | undefined>>
): SecretEntry[] =>
  Object.entries(secrets).map(([name, value]) => toSecretEntry(name, value));

/**
 * The secrets, read only after the administrator page guard passes, so a
 * request without the grant never evaluates them.
 */
export const loadSecrets = (): Promise<SecretEntry[]> =>
  runAdministrationPage(
    "secrets.list",
    Effect.sync(() => toSecretEntries(readDeploymentSecrets())),
    Layer.empty
  );
