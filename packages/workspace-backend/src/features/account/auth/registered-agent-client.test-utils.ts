import { Effect, Layer } from "effect";
import { ContainerAccountReaders } from "./container-auth";

export type DirectoryOutcome =
  | { readonly kind: "found"; readonly name: string; readonly host?: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unconfigured" };

export const recordRegisteredClients = (
  directoryOutcome: DirectoryOutcome,
  metadataClientId: string
) => {
  const directoryLookups: string[] = [];
  const query = (sql: string, params: readonly unknown[]) => {
    if (!sql.includes('"oauth_client"')) return [];
    const id = String(params[0] ?? "");
    directoryLookups.push(id);
    if (directoryOutcome.kind === "unavailable")
      throw new Error("Synthetic directory lookup failure");
    if (directoryOutcome.kind !== "found") return [];
    return [
      [
        directoryOutcome.name,
        directoryOutcome.host === undefined
          ? null
          : `https://${directoryOutcome.host}`,
        id === metadataClientId ? "cimd" : null,
        new Date(),
      ],
    ];
  };
  const readersLayer =
    directoryOutcome.kind === "unconfigured"
      ? Layer.succeed(ContainerAccountReaders, null)
      : Layer.succeed(
          ContainerAccountReaders,
          ContainerAccountReaders.fromAuthority(
            {
              listPasskeys: () => Promise.resolve([]),
              getOAuthConsents: () => Promise.resolve([]),
            },
            {
              find: () =>
                Effect.die(
                  new Error(
                    "A consent read must never trigger client discovery"
                  )
                ),
            }
          )
        );

  return { directoryLookups, query, readersLayer };
};
