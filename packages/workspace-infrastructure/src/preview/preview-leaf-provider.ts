// Only the selected leaf reaches the remover. A stock provider could
// retry a conflict or remove related resources without authorization.
import { QueueProvider } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import { Service, ServiceProvider } from "@alchemy.run/gcp/Run/Service";
import { Secret, SecretProvider } from "@alchemy.run/gcp/SecretManager";
import { previewSandboxProjectNumber } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PreviewEnvironmentTarget } from "./preview-environment-target";
import { externalImagesOnly } from "./preview-image-runtime";
import {
  decodeNotFound,
  type previewProviderHttp,
} from "./preview-provider-http";

const refused = () => Effect.die("Preview resource removal refused");

export const confirmLeafAbsence = (
  http: NonNullable<ReturnType<typeof previewProviderHttp>>,
  url: string
) =>
  http.exchange("GET", url).pipe(
    Effect.map(
      ({ status, text }) =>
        status === 404 && Option.isSome(decodeNotFound(text))
    ),
    Effect.orDie
  );

export const previewSecretRemoval = (
  resources: PreviewEnvironmentTarget["desired"]["resources"],
  id: string,
  secretId: string,
  identity: string
) => {
  const name = `projects/${resources.project}/secrets/${secretId}`;
  return {
    id,
    type: Secret.Type,
    url: `https://secretmanager.googleapis.com/v1/${name}`,
    props: {
      secretId,
      replication: {
        userManaged: { replicas: [{ location: resources.region }] },
      },
    },
    attributes: Schema.is(
      Schema.Struct({
        secretId: Schema.Literal(secretId),
        project: Schema.Literal(resources.project),
        name: Schema.Literals([
          name,
          `projects/${previewSandboxProjectNumber}/secrets/${secretId}`,
        ]),
        etag: Schema.Literal(identity),
      })
    ),
  };
};

type DeleteCall = Parameters<
  Provider.ProviderService<Service | Secret | IAM.ServiceAccount>["delete"]
>[0];

export const leafRemovalProviders = (
  remove: (call: DeleteCall) => Effect.Effect<void>
) => {
  const accounts = Provider.effect(
    IAM.ServiceAccount,
    Effect.gen(function* () {
      const account = yield* IAM.ServiceAccount.Provider;
      return { ...account, read: refused, reconcile: refused, delete: remove };
    })
  ).pipe(Layer.provide(IAM.ServiceAccountProvider()));
  const secrets = Provider.effect(
    Secret,
    Effect.gen(function* () {
      const secret = yield* Secret.Provider;
      return { ...secret, read: refused, reconcile: refused, delete: remove };
    })
  ).pipe(Layer.provide(SecretProvider()));
  const services = Provider.effect(
    Service,
    Effect.gen(function* () {
      const service = yield* Service.Provider;
      return { ...service, read: refused, reconcile: refused, delete: remove };
    })
  ).pipe(
    Layer.provide(ServiceProvider().pipe(Layer.provide(externalImagesOnly)))
  );
  return {
    foundation: Layer.mergeAll(
      IAM.MemberProvider(),
      QueueProvider(),
      accounts,
      secrets
    ),
    services,
  };
};
