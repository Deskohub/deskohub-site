// The Cloud Run create contract of one PR's first service rollout: for each
// of the three services its draining declaration holds, the exact requests
// Alchemy beta.87's Run.Service provider makes to create it, and checks of
// Google's answers. Nothing here sends a request or grants authority; a
// protected transport decides whether each request may go out.
//
// The props come from the approved target and the real declaration,
// registered in a fresh in-memory copy of the PR's own stack, with the
// ownership labels Alchemy computes there. A first rollout pins version 1
// of the PR's database secret, the only version a fresh secret can hold.
//
// The provider reads the service, reads its user-supplied runtime account
// for its unique ID, reads the service again, POSTs the create, polls the
// returned operation and reads the service until it is ready. It PATCHes
// the service when that readback differs from the props by its own
// comparison. `identity` accepts only a ready readback the provider leaves
// alone and that carries no field this environment never sets.

import { isDeepStrictEqual } from "node:util";
import {
  alchemyLabelKeys,
  createInternalLabels,
  toLabels,
} from "@alchemy.run/gcp";
import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewServiceAccounts,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  type PreviewRole,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { isOutput } from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { unboundProviders } from "../stack-registration";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import {
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { providerTimestampPattern } from "./preview-provider-time";

/** Cloud Run's global v2 host, as the installed provider calls it. */
export const cloudRunOrigin = "https://run.googleapis.com";
/** IAM's global host, where the provider reads the runtime account. */
const iamOrigin = "https://iam.googleapis.com";

/** The only database secret version a first rollout may pin. */
const initialDatabaseVersion = "1";

type ServiceProps = ReturnType<typeof previewEnvironmentServiceProps>;

/** The service the provider POSTs, in its own key order. */
export interface PreviewServiceCreateBody {
  /** The declared labels and Alchemy's ownership labels. */
  readonly labels: Readonly<Record<string, string>>;
  readonly invokerIamDisabled: boolean;
  readonly scaling: ServiceProps["scaling"];
  readonly traffic: ServiceProps["traffic"];
  readonly template: ServiceProps["template"];
}

/** A Cloud Run long-running operation the create returned or a poll read. */
export interface PreviewServiceOperation {
  /** The operation's full resource name. */
  readonly name: string;
  /** The GET the provider sends to poll it. */
  readonly url: string;
  /** Whether Cloud Run reports it finished, without an error. */
  readonly done: boolean;
}

/** The create contract of one of the PR's Cloud Run services. */
export interface PreviewInitialService {
  /** The service's top-level logical ID in the PR's environment stack. */
  readonly logicalId: string;
  /** The role the service serves. */
  readonly role: PreviewRole;
  /** The GET the provider sends to read the service, before and after. */
  readonly readUrl: string;
  /** The POST that creates the service. */
  readonly createUrl: string;
  /** The exact JSON body of that POST. */
  readonly body: PreviewServiceCreateBody;
  /** The provider reads the service again after its create settles. */
  readonly readAfterCreate: true;
  /**
   * The runtime account the provider reads by email before it creates the
   * service: its foundation logical ID and the exact GET.
   */
  readonly runtimeAccount: {
    readonly logicalId: string;
    readonly readUrl: string;
  };
  /**
   * The operation in a 200 POST answer or operation poll: Cloud Run's
   * create of exactly this service, not failed. `undefined` otherwise.
   */
  readonly operation: (text: string) => PreviewServiceOperation | undefined;
  /**
   * The service's UID when `text` is a 200 GET answer for exactly this
   * PR's service, ready on the approved revision with all traffic, the
   * invoker check on, and nothing the provider would patch or adopt;
   * otherwise `undefined`.
   */
  readonly identity: (text: string) => string | undefined;
}

class InitialServicesRefused extends Data.TaggedError(
  "PreviewInitialServicesRefused"
) {
  override readonly message = "Invalid preview initial service bindings";
}

const exactly = { onExcessProperty: "error" } as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const etag = /^[A-Za-z0-9+/="_-]{1,256}$/;
const principal = /^[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9.-]{1,253}$/;
const dnsLabel = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const serviceType = "type.googleapis.com/google.cloud.run.v2.Service";

const timestamp = Schema.String.check(
  Schema.isPattern(providerTimestampPattern)
);
const succeeded = (type: Schema.Codec<string>) =>
  Schema.Struct({
    type,
    state: Schema.Literal("CONDITION_SUCCEEDED"),
    lastTransitionTime: Schema.optionalKey(timestamp),
  });

/** One exact record of string literals, as labels or an env value. */
const literalRecord = (record: Readonly<Record<string, string>>) =>
  Schema.Struct(Record.map(record, (value) => Schema.Literal(value)));

type EnvVar = ServiceProps["template"]["containers"][number]["env"][number];

const envSchema = (env: EnvVar) =>
  env.valueSource !== undefined
    ? Schema.Struct({
        name: Schema.Literal(env.name),
        valueSource: Schema.Struct({
          secretKeyRef: Schema.Struct({
            secret: Schema.Literal(env.valueSource.secretKeyRef.secret),
            version: Schema.Literal(env.valueSource.secretKeyRef.version),
          }),
        }),
      })
    : Schema.Struct({
        name: Schema.Literal(env.name),
        value: Schema.Literal(env.value),
      });

/** The one container and the one traffic route every role declares. */
const soleSpec = ({ template, traffic }: ServiceProps) => {
  const [container, ...containers] = template.containers;
  const [route, ...routes] = traffic;
  if (
    container === undefined ||
    route === undefined ||
    containers.length > 0 ||
    routes.length > 0
  ) {
    throw new Error("Unexpected preview service props");
  }
  return { container, route };
};

/** Scaling exactly as declared. Cloud Run omits a zero minimum. */
const scalingSchema = (scaling: ServiceProps["scaling"]) =>
  Schema.Struct({
    maxInstanceCount: Schema.Literal(scaling.maxInstanceCount),
  });

/**
 * Exactly the Cloud Run v2 service a create from `props` converges to:
 * the declared spec, Google's documented defaults for what it leaves
 * unset, and output-only status of a ready service on the approved
 * revision. Any other field fails the decode.
 */
const readyServiceSchema = (
  name: string,
  props: ServiceProps,
  labels: Readonly<Record<string, string>>,
  origin: string
) => {
  const { template } = props;
  const { container, route } = soleSpec(props);
  const taggedOrigin = taggedCloudRunOrigin(origin, route.tag);
  if (!taggedOrigin) throw new Error("Invalid preview service origin");
  const revisionName = Schema.Literal(`${name}/revisions/${template.revision}`);
  const { port } = container.startupProbe.httpGet;
  return Schema.Struct({
    name: Schema.Literal(name),
    uid: Schema.String.check(Schema.isPattern(uuid)),
    generation: Schema.Literal("1"),
    observedGeneration: Schema.Literal("1"),
    labels: literalRecord(labels),
    annotations: Schema.optionalKey(Schema.Record(Schema.String, Schema.Never)),
    createTime: timestamp,
    updateTime: Schema.optionalKey(timestamp),
    creator: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(principal))
    ),
    lastModifier: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(principal))
    ),
    etag: Schema.optionalKey(Schema.String.check(Schema.isPattern(etag))),
    launchStage: Schema.optionalKey(Schema.Literal("GA")),
    ingress: Schema.optionalKey(Schema.Literal("INGRESS_TRAFFIC_ALL")),
    invokerIamDisabled: Schema.optionalKey(Schema.Literal(false)),
    defaultUriDisabled: Schema.optionalKey(Schema.Literal(false)),
    iapEnabled: Schema.optionalKey(Schema.Literal(false)),
    reconciling: Schema.optionalKey(Schema.Literal(false)),
    scaling: scalingSchema(props.scaling),
    template: Schema.Struct({
      revision: Schema.Literal(template.revision),
      labels: literalRecord(template.labels),
      serviceAccount: Schema.Literal(template.serviceAccount),
      scaling: scalingSchema(template.scaling),
      timeout: Schema.optionalKey(Schema.Literal("300s")),
      maxInstanceRequestConcurrency: Schema.optionalKey(Schema.Literal(80)),
      containers: Schema.Tuple([
        Schema.Struct({
          name: Schema.optionalKey(
            Schema.String.check(Schema.isPattern(dnsLabel))
          ),
          image: Schema.Literal(container.image),
          env: Schema.Tuple(container.env.map(envSchema)),
          resources: Schema.Struct({
            limits: Schema.Struct({
              memory: Schema.Literal(container.resources.limits.memory),
              cpu: Schema.optionalKey(Schema.Literals(["1", "1000m"])),
            }),
            cpuIdle: Schema.Literal(container.resources.cpuIdle),
            startupCpuBoost: Schema.Literal(
              container.resources.startupCpuBoost
            ),
          }),
          ports: Schema.Tuple(
            container.ports.map(({ containerPort }) =>
              Schema.Struct({
                name: Schema.optionalKey(Schema.Literal("http1")),
                containerPort: Schema.Literal(containerPort),
              })
            )
          ),
          // Cloud Run's defaults for what the props leave unset, as the
          // provider fills them before it compares.
          startupProbe: Schema.Struct({
            httpGet: Schema.Struct({
              path: Schema.Literal(container.startupProbe.httpGet.path),
              port: Schema.Literal(port),
            }),
            initialDelaySeconds: Schema.optionalKey(Schema.Literal(0)),
            timeoutSeconds: Schema.optionalKey(Schema.Literal(1)),
            periodSeconds: Schema.optionalKey(Schema.Literal(10)),
            failureThreshold: Schema.optionalKey(Schema.Literal(3)),
          }),
        }),
      ]),
    }),
    traffic: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal(route.type),
        revision: Schema.Literal(route.revision),
        percent: Schema.Literal(route.percent),
        tag: Schema.Literal(route.tag),
      }),
    ]),
    trafficStatuses: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal(route.type),
        revision: Schema.Literal(route.revision),
        percent: Schema.Literal(route.percent),
        tag: Schema.Literal(route.tag),
        uri: Schema.Literal(taggedOrigin),
      }),
    ]),
    uri: Schema.Literal(origin),
    // The deterministic origin and Cloud Run's hashed one for the service.
    urls: Schema.optionalKey(
      Schema.Array(
        Schema.Union([
          Schema.Literal(origin),
          Schema.String.check(
            Schema.isPattern(
              new RegExp(
                `^https://${props.serviceId}-[a-z0-9]{10}-[a-z]{2}\\.a\\.run\\.app$`
              )
            )
          ),
        ])
      )
    ),
    latestReadyRevision: revisionName,
    latestCreatedRevision: revisionName,
    terminalCondition: succeeded(Schema.Literal("Ready")),
    conditions: Schema.optionalKey(
      Schema.Array(
        succeeded(Schema.Literals(["RoutesReady", "ConfigurationsReady"]))
      )
    ),
  });
};

/** Cloud Run's create operation of one service, as Alchemy polls it. */
const operationSchema = (service: string, location: string) => {
  // Google may name the project by ID or by number.
  const pattern = new RegExp(
    `^projects/(?:${previewSandboxProject}|${previewSandboxProjectNumber})/locations/${location}/operations/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`
  );
  // Only the type and name of the operation's service are checked: the
  // provider reads neither, and its readback is checked in full.
  const subject = Schema.StructWithRest(
    Schema.Struct({
      "@type": Schema.Literal(serviceType),
      name: Schema.Literal(service),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
  );
  return Schema.Struct({
    name: Schema.String.check(Schema.isPattern(pattern)),
    metadata: subject,
    done: Schema.optionalKey(Schema.Boolean),
    response: Schema.optionalKey(subject),
  });
};

const unexpected = () => {
  throw new Error("The preview service declaration is unexpected");
};

const initialService = (
  role: PreviewRole,
  props: ServiceProps,
  ownership: Readonly<Record<string, string>>,
  origin: string
): PreviewInitialService => {
  const parent = `projects/${previewSandboxProject}/locations/${props.location}`;
  const name = `${parent}/services/${props.serviceId}`;
  const labels = { ...toLabels(props.labels), ...ownership };
  const { container } = soleSpec(props);
  // The provider's create body: its own key order, with the probe it lifts
  // onto the main container and the user-supplied runtime account.
  const body: PreviewServiceCreateBody = {
    labels,
    invokerIamDisabled: props.invokerIamDisabled,
    scaling: props.scaling,
    traffic: props.traffic,
    template: {
      ...props.template,
      containers: [{ ...container, startupProbe: container.startupProbe }],
    },
  };
  const readService = Schema.decodeUnknownOption(
    Schema.fromJsonString(readyServiceSchema(name, props, labels, origin))
  );
  const readOperation = Schema.decodeUnknownOption(
    Schema.fromJsonString(operationSchema(name, props.location))
  );
  const runtime = previewServiceAccounts[role].runtime;
  return Object.freeze({
    logicalId: previewServiceLogicalIds[role],
    role,
    readUrl: `${cloudRunOrigin}/v2/${name}`,
    createUrl: `${cloudRunOrigin}/v2/${parent}/services?serviceId=${props.serviceId}`,
    body: Object.freeze(body),
    readAfterCreate: true,
    runtimeAccount: Object.freeze({
      logicalId: previewAccountLogicalIds[runtime],
      readUrl: `${iamOrigin}/v1/projects/-/serviceAccounts/${props.template.serviceAccount}`,
    }),
    // A failed operation carries `error`, which the exact decode refuses.
    operation: (text: string) => {
      const operation = Option.getOrUndefined(readOperation(text, exactly));
      if (
        operation === undefined ||
        (operation.response !== undefined && operation.done !== true)
      ) {
        return undefined;
      }
      return Object.freeze({
        name: operation.name,
        url: `${cloudRunOrigin}/v2/${operation.name}`,
        done: operation.done === true,
      });
    },
    identity: (text: string) =>
      Option.getOrUndefined(
        Option.map(readService(text, exactly), (service) => service.uid)
      ),
  });
};

/**
 * Registers the PR's draining environment with its services in a fresh
 * in-memory copy of its own stack, checks each declared service against
 * the approved target's props, and derives their create contracts with
 * the ownership labels Alchemy computes in that stack.
 */
const initialServices = Effect.fn("PreviewInitialServices.derive")(function* (
  input: PreviewServiceBindings
) {
  const target = yield* previewEnvironmentTarget(input);
  if (target.databaseVersion !== initialDatabaseVersion) return unexpected();
  const { resources } = yield* declarePreviewEnvironmentServices(
    input,
    "draining"
  );
  const stack = yield* Stack;
  const declared = Object.entries(stack.resources).filter(
    ([, resource]) => resource.Type === "GCP.Run.Service"
  );
  const logicalIds = new Set<string>(Object.values(previewServiceLogicalIds));
  if (
    declared.length !== logicalIds.size ||
    !declared.every(([id]) => logicalIds.has(id))
  ) {
    return unexpected();
  }
  return yield* Effect.all(
    Record.collect(
      previewServiceLogicalIds,
      Effect.fn(function* (role, logicalId) {
        const props = previewEnvironmentServiceProps(role, target);
        const { template, ...rest } = stack.resources[logicalId]?.Props ?? {};
        // The declaration checks its own runtime account and secret access
        // before it hands back exactly these template props on deploy. The
        // platform marks a service with no `main` as an external image.
        const { template: _, ...expected } = props;
        if (
          !isOutput(template) ||
          !isDeepStrictEqual(rest, { ...expected, isExternal: true })
        ) {
          return unexpected();
        }
        const ownership = yield* createInternalLabels(logicalId);
        if (ownership[alchemyLabelKeys.stage] !== resources.environment_id) {
          return unexpected();
        }
        return initialService(
          role,
          props,
          ownership,
          target.desired.resources.service_origins[role]
        );
      })
    )
  );
});

/**
 * The create contracts of one PR's three Cloud Run services for its first
 * rollout, in role order, or a failure for bindings that are not a valid
 * first rollout pinning database secret version 1.
 */
export const previewInitialServices = Effect.fn("PreviewInitialServices")(
  function* (bindings: PreviewServiceBindings) {
    const { stage, stack } = previewEnvironmentResources({
      repositoryId: deskohubRepositoryId,
      prNumber: Number(bindings.approval.pr_number),
    }).state;
    const services = yield* initialServices(bindings).pipe(
      Effect.provide(unboundProviders),
      Effect.provideService(Stack, {
        name: stack,
        stage,
        resources: {},
        bindings: {},
        actions: {},
      }),
      Effect.provideService(Stage, stage)
    );
    return Object.freeze<ReadonlyArray<PreviewInitialService>>(services);
  },
  Effect.catchCause(() => Effect.fail(new InitialServicesRefused()))
);
