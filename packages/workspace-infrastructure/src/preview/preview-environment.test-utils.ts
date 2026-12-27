import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { evaluate as resolveOutput } from "alchemy/Output";
import * as Effect from "effect/Effect";

export const scope = (prNumber: number) =>
  previewEnvironmentResources({ repositoryId: 1015951989, prNumber });

// Simulate the outputs of the declared resources without installing a provider.
type SimulatedOutputs = {
  readonly [logicalId: string]:
    | {
        readonly name: string;
        readonly email?: string;
      }
    | undefined;
};
export const outputsFor = (prNumber: number): SimulatedOutputs => {
  const env = scope(prNumber);
  return {
    ...Object.fromEntries(
      Object.entries(previewAccountLogicalIds).map(([role, id]) => {
        const email = env.service_accounts[role];
        return [
          id,
          { email, name: `projects/${env.project}/serviceAccounts/${email}` },
        ];
      })
    ),
    ...Object.fromEntries(
      previewQueueTopics.map((topic) => [
        previewQueueLogicalIds[topic],
        {
          name: `projects/${env.project}/locations/${env.region}/queues/${env.queues[topic]}`,
        },
      ])
    ),
    ...Object.fromEntries(
      Object.entries(previewFoundationSecrets).map(([purpose, { secret }]) => [
        secret,
        {
          name: `projects/${env.project}/secrets/${previewEnvironmentSecretId(env.environment_id, purpose)}`,
        },
      ])
    ),
  };
};

// The foundation's outputs plus the secret grants and the services.
export const serviceOutputsFor = (prNumber: number) => {
  const env = scope(prNumber);
  const databaseName = `projects/${env.project}/secrets/${previewEnvironmentSecretId(env.environment_id, "database")}`;
  const settingsName = `projects/${env.project}/secrets/${previewEnvironmentSecretId(env.environment_id, "settings")}`;
  const { database, settings } = previewFoundationSecrets;
  return {
    ...outputsFor(prNumber),
    [database.accessors.api]: {
      name: databaseName,
      member: `serviceAccount:${env.service_accounts.api}`,
    },
    [database.accessors.worker]: {
      name: databaseName,
      member: `serviceAccount:${env.service_accounts.worker}`,
    },
    [settings.accessors.api]: {
      name: settingsName,
      member: `serviceAccount:${env.service_accounts.api}`,
    },
    [settings.accessors.worker]: {
      name: settingsName,
      member: `serviceAccount:${env.service_accounts.worker}`,
    },
    ...Object.fromEntries(
      Object.entries(previewServiceLogicalIds).flatMap(([role, id]) => {
        const name = `projects/${env.project}/locations/${env.region}/services/${env.services[role]}`;
        return [
          [id, { name }],
          [`${id}Invoker`, { name }],
        ];
      })
    ),
  };
};

export const resolve = <A>(props: A, outputs = outputsFor(1878)) =>
  Effect.runPromise(
    resolveOutput(props, outputs).pipe(Effect.provide(Alchemy.inMemoryState()))
  );

export const previewAction = (file: string) =>
  import(
    new URL(
      `../../../../.github/actions/workspace-backend-preview/${file}.mjs`,
      import.meta.url
    ).href
  );
