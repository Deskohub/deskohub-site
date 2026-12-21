// Offline desired stack only. Do not apply a partial rollout as an Alchemy
// stack: omitted services would be destroyed.
import * as IAM from "@alchemy.run/gcp/IAM";
import { Service } from "@alchemy.run/gcp/Run/Service";
import {
  previewEnvironmentSecretId,
  previewFrontendGrantLogicalId,
  previewFrontendPrincipal,
  previewServiceAccounts,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import {
  declarePreviewEnvironmentDatabase,
  declarePreviewEnvironmentDatabaseAfterDrain,
} from "./preview-environment-database";
import {
  type PreviewQueueMode,
  type PreviewQueueTopic,
  remainingQueueTopics,
} from "./preview-environment-queues";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import {
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import {
  type PreviewServiceChange,
  previewServiceChangeTargets,
} from "./preview-service-change";

/**
 * How far a closing preview has withdrawn access. `frontend-withdrawn` drops
 * only the deployment's workload identity grant; `api-closed` also drops the
 * API's invocation grant. Worker grants stay so queued work can drain.
 */
export type PreviewClosingAdmission = "frontend-withdrawn" | "api-closed";

const apiClosedGrants: ReadonlyArray<string> = Object.freeze([
  previewFrontendGrantLogicalId,
  previewServiceInvokerLogicalIds.api,
]);

// A map, not an object: a lookup must never coerce or reach the prototype.
const closedGrantsByAdmission: ReadonlyMap<
  PreviewClosingAdmission,
  ReadonlyArray<string>
> = new Map([
  ["frontend-withdrawn", Object.freeze([previewFrontendGrantLogicalId])],
  ["api-closed", apiClosedGrants],
]);

/** Declares one PR's database, queues and accounts under the services. */
type DeclareFoundation = (
  prNumber: number
) => ReturnType<typeof declarePreviewEnvironmentDatabase>;

// The checked target each role's service and invocation grant follow. The
// foundation and the frontend grant follow the API's target.
type PreviewServiceTargets = Readonly<
  Record<PreviewRole, PreviewEnvironmentTarget>
>;

const checkSecretAccess = (
  email: string | undefined,
  serviceAccount: string,
  name: string | undefined,
  member: string | undefined,
  secretId: string,
  purpose: "database" | "settings"
) => {
  if (
    !email ||
    email !== serviceAccount ||
    sandboxSecretIdFromName(name) !== secretId ||
    member !== `serviceAccount:${email}`
  ) {
    throw new Error(`Unexpected preview ${purpose} access`);
  }
};

const declarePreviewServices = Effect.fn("PreviewEnvironmentServices.declare")(
  function* (
    targets: PreviewServiceTargets,
    declareFoundation: DeclareFoundation,
    closed: ReadonlyArray<string>
  ) {
    const target = targets.api;
    const frontendPrincipal = yield* Effect.try(() =>
      previewFrontendPrincipal(target.deploymentId)
    ).pipe(Effect.orDie);
    const foundation = yield* declareFoundation(
      Number(target.desired.resources.pr_number)
    );
    const { resources, accounts, databaseAccessors, settingsAccessors } =
      foundation;
    const databaseSecretId = previewEnvironmentSecretId(
      resources.environment_id,
      "database"
    );
    const settingsSecretId = previewEnvironmentSecretId(
      resources.environment_id,
      "settings"
    );
    const declared = yield* Effect.all(
      Record.map(
        previewServiceLogicalIds,
        Effect.fn("PreviewEnvironmentServices.service")(function* (
          id: string,
          role: PreviewRole
        ) {
          const { runtime, invoker } = previewServiceAccounts[role];
          const props = previewEnvironmentServiceProps(role, targets[role]);
          // The service must follow its own runtime's secret access grants.
          const databaseAccess = databaseAccessors[runtime];
          const settingsAccess =
            role === "api" || role === "tasks-worker"
              ? settingsAccessors[runtime]
              : undefined;
          const template = settingsAccess
            ? Output.map(
                Output.all(
                  accounts[runtime].email,
                  databaseAccess.name,
                  databaseAccess.member,
                  settingsAccess.name,
                  settingsAccess.member
                ),
                ([email, dbName, dbMember, signName, signMember]) => {
                  checkSecretAccess(
                    email,
                    props.template.serviceAccount,
                    dbName,
                    dbMember,
                    databaseSecretId,
                    "database"
                  );
                  checkSecretAccess(
                    email,
                    props.template.serviceAccount,
                    signName,
                    signMember,
                    settingsSecretId,
                    "settings"
                  );
                  return props.template;
                }
              )
            : Output.map(
                Output.all(
                  accounts[runtime].email,
                  databaseAccess.name,
                  databaseAccess.member
                ),
                ([email, dbName, dbMember]) => {
                  checkSecretAccess(
                    email,
                    props.template.serviceAccount,
                    dbName,
                    dbMember,
                    databaseSecretId,
                    "database"
                  );
                  return props.template;
                }
              );
          const service = yield* Service(id, { ...props, template });
          const grantId = previewServiceInvokerLogicalIds[role];
          if (closed.includes(grantId)) return { service, granted: [] };
          const expected = `projects/${resources.project}/locations/${resources.region}/services/${props.serviceId}`;
          const grant = yield* IAM.Member(grantId, {
            kind: "run.service",
            name: Output.map(service.name, (name) => {
              if (name !== expected) {
                throw new Error("Unexpected preview service");
              }
              return name;
            }),
            role: "roles/run.invoker",
            member: Output.map(accounts[invoker].email, (email) => {
              if (!email || email !== resources.service_accounts[invoker]) {
                throw new Error("Unexpected preview invoker");
              }
              return `serviceAccount:${email}`;
            }),
          });
          return {
            service,
            granted: [
              Output.map(grant.name, (name) => {
                if (name !== expected)
                  throw new Error("Unexpected preview service grant");
                return name;
              }),
            ],
          };
        })
      )
    );
    // Only the checked deployment may act as this PR's frontend invoker. The
    // grant stays while draining, like the invocation grants, until a closing
    // admission withdraws it.
    // Defer this last permission until each service and its invocation grant
    // have finished. A failed worker must leave frontend access closed.
    const services = Record.map(declared, ({ service }) => service);
    if (closed.includes(previewFrontendGrantLogicalId)) {
      return { ...foundation, services };
    }
    const grants = Object.values(declared).flatMap(({ granted }) => granted);
    const frontendInvoker = accounts["frontend-invoker"];
    yield* IAM.Member(previewFrontendGrantLogicalId, {
      kind: "iam.serviceAccount",
      name: Output.map(
        Output.all(frontendInvoker.name, frontendInvoker.email, ...grants),
        ([name, email]) => {
          const expected = resources.service_accounts["frontend-invoker"];
          if (
            !email ||
            email !== expected ||
            name !== `projects/${resources.project}/serviceAccounts/${expected}`
          ) {
            throw new Error("Unexpected preview frontend invoker");
          }
          return name;
        }
      ),
      role: "roles/iam.workloadIdentityUser",
      member: frontendPrincipal,
    });
    return { ...foundation, services };
  },
  adopt(false)
);

const openGrants: ReadonlyArray<string> = Object.freeze([]);

// Every service of one checked head.
const declareHead = (
  input: PreviewServiceBindings,
  mode: PreviewQueueMode,
  closed: ReadonlyArray<string>
) =>
  Effect.flatMap(previewEnvironmentTarget(input), (target) =>
    declarePreviewServices(
      Record.map(previewServiceLogicalIds, () => target),
      (prNumber) => declarePreviewEnvironmentDatabase({ prNumber, mode }),
      closed
    )
  );

/**
 * Declares one PR's services and their grants on top of its database,
 * queues and accounts. No resource is ever adopted, even under an ambient
 * adopt policy such as `--adopt`.
 */
export const declarePreviewEnvironmentServices = (
  input: PreviewServiceBindings,
  mode: PreviewQueueMode
) => declareHead(input, mode, openGrants);

/**
 * Declares the same services as `declarePreviewEnvironmentServices`, under
 * the same logical IDs, without the grants the admission has withdrawn. An
 * unknown admission refuses before anything is declared.
 */
export const declareClosingPreviewServices = Effect.fn(
  "PreviewEnvironmentServices.declareClosing"
)(function* (
  input: PreviewServiceBindings,
  mode: PreviewQueueMode,
  admission: PreviewClosingAdmission
) {
  const closed = closedGrantsByAdmission.get(admission);
  if (!closed) {
    return yield* Effect.die(new Error("Invalid preview closing admission"));
  }
  return yield* declareHead(input, mode, closed);
}, adopt(false));

/**
 * Declares the same stack as `declareClosingPreviewServices` while draining
 * with the API closed, without the Cloud Tasks queues already drained and
 * deleted. `remaining` must be a suffix of `previewQueueTopics`, in its
 * order, from all five queues to none: the controller deletes one drained
 * queue at a time from the front. Every other row keeps its props and
 * dependencies. Anything else refuses before any declaration.
 */
export const declareAfterPreviewDrain = Effect.fn(
  "PreviewEnvironmentServices.declareAfterDrain"
)(function* (
  bindings: PreviewServiceBindings,
  remaining: ReadonlyArray<PreviewQueueTopic>
) {
  const retained = yield* Option.match(remainingQueueTopics(remaining), {
    onNone: () => Effect.die(new Error("Invalid remaining preview queues")),
    onSome: Effect.succeed,
  });
  const target = yield* previewEnvironmentTarget(bindings);
  return yield* declarePreviewServices(
    Record.map(previewServiceLogicalIds, () => target),
    (prNumber) =>
      declarePreviewEnvironmentDatabaseAfterDrain({
        prNumber,
        remaining: retained,
      }),
    apiClosedGrants
  );
}, adopt(false));

/**
 * Declares one step of moving a closed, draining PR's services to its next
 * head: exactly what `declareClosingPreviewServices(previous, "draining",
 * "api-closed")` declares, under the same logical IDs and grants, except that
 * each service up to and including `through` follows `next`, in the order the
 * tasks worker, the scheduler worker, then the API. After the API step it
 * declares exactly the closed draining stack of `next`. An invalid change
 * refuses before anything is declared; no resource is ever adopted.
 */
export const declarePreviewServiceChange = Effect.fn(
  "PreviewEnvironmentServices.declareChange"
)(function* (change: PreviewServiceChange) {
  const { previous, next, moved } = yield* previewServiceChangeTargets(change);
  yield* declarePreviewServices(
    Record.map(previewServiceLogicalIds, (_id, role) =>
      moved.includes(role) ? next : previous
    ),
    (prNumber) =>
      declarePreviewEnvironmentDatabase({ prNumber, mode: "draining" }),
    apiClosedGrants
  );
}, adopt(false));
