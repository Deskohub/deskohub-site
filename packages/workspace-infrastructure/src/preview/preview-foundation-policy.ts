// The direct IAM policy writes of one PR's draining database foundation, as
// the installed Alchemy `IAM.Member` provider sends them for a first deploy.
//
// A protected HTTP wrapper asks `prepare` about each IAM policy request
// before sending it and passes every 200 response text to `accept`. The
// policy only allows the provider's exact getIamPolicy and setIamPolicy
// requests on this PR's own database secret and tasks invoker. Each resource
// starts from a fresh empty policy, and every write adds one expected,
// as-yet-unwritten grant under the current etag. The response and an exact
// readback at the new etag confirm each write. Any doubt refuses the request,
// and the policy refuses everything after its first refusal.

import {
  previewAccountLogicalIds,
  previewCloudTasksAgent,
  previewDatabaseSecretLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewQueueInvokerGrantLogicalIds,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** An IAM policy request exactly as the provider's fetch built it. */
export interface PreviewFoundationPolicyRequest {
  /** The literal `new Request(...).url`. */
  readonly url: string;
  readonly method: string;
  /** The raw request body, or an empty string. */
  readonly body: string;
}

/** What the wrapper may send for one allowed request. */
export interface PreviewFoundationPolicyStep {
  /** Logical ID of the resource whose policy the request reads or writes. */
  readonly parentId: string;
  /** Logical ID of the one grant a write adds; absent for a read. */
  readonly logicalId?: string;
  /** The validated JSON body to send; absent when the request has none. */
  readonly body?: string;
  /** Validates a 200 response's text; false refuses the whole operation. */
  readonly accept: (text: string) => boolean;
}

/** Final etags once every direct grant read back exactly. */
export interface PreviewFoundationPolicyConfirmation {
  /** The database secret's policy etag. */
  readonly access: string;
  /** The tasks invoker's policy etag. */
  readonly invoker: string;
}

export interface PreviewFoundationPolicy {
  readonly prepare: (
    input: PreviewFoundationPolicyRequest
  ) => PreviewFoundationPolicyStep | undefined;
  readonly confirmed: () => PreviewFoundationPolicyConfirmation | undefined;
}

const secretAccessor = "roles/secretmanager.secretAccessor";
const serviceAccountUser = "roles/iam.serviceAccountUser";
const tokenCreator = "roles/iam.serviceAccountTokenCreator";

// The provider asks for version 3 so conditional bindings would show.
const getSuffix = ":getIamPolicy?options.requestedPolicyVersion=3";
const setSuffix = ":setIamPolicy";

interface Grant {
  readonly logicalId: string;
  readonly role: string;
  readonly member: string;
}

interface Target {
  readonly parentId: string;
  readonly getUrl: string;
  readonly getMethod: "GET" | "POST";
  readonly setUrl: string;
  readonly grants: ReadonlyArray<Grant>;
}

/** A policy as this module reads it: role to members, no conditions. */
interface Policy {
  readonly etag: string;
  readonly version: 1 | undefined;
  readonly bindings: ReadonlyMap<string, ReadonlySet<string>>;
}

interface TargetState {
  /** The last policy read back or written; undefined until the fresh read. */
  policy?: Policy;
  /** Every etag this resource's policy has carried. */
  readonly etags: Set<string>;
  /** Grants written and acknowledged. */
  readonly written: Set<string>;
  /** True once the current policy read back exactly. */
  readBack: boolean;
}

const exact = { onExcessProperty: "error" } as const;

// Only an unconditional policy at version 1 or no version belongs here.
const policySchema = Schema.Struct({
  etag: Schema.String.check(Schema.makeFilter(isIamPolicyEtag)),
  version: Schema.optionalKey(Schema.Literal(1)),
  bindings: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        role: Schema.String,
        members: Schema.Array(Schema.String),
      })
    )
  ),
});

const decodeRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.String,
    method: Schema.String,
    body: Schema.String,
  }),
  exact
);
const decodePolicy = Schema.decodeUnknownOption(
  Schema.fromJsonString(policySchema),
  exact
);
const decodeSetBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ policy: policySchema })),
  exact
);

/** A decoded policy with distinct roles and members, or undefined. */
const policyOf = (decoded: typeof policySchema.Type): Policy | undefined => {
  const bindings = new Map<string, Set<string>>();
  for (const { role, members } of decoded.bindings ?? []) {
    const distinct = new Set(members);
    if (
      bindings.has(role) ||
      members.length === 0 ||
      distinct.size !== members.length
    ) {
      return undefined;
    }
    bindings.set(role, distinct);
  }
  return { etag: decoded.etag, version: decoded.version, bindings };
};

/** The policy in a response text, or undefined. */
const responsePolicy = (text: string) =>
  Option.match(decodePolicy(text), {
    onNone: () => undefined,
    onSome: policyOf,
  });

const sameBindings = (left: Policy["bindings"], right: Policy["bindings"]) =>
  left.size === right.size &&
  [...left].every(([role, members]) => {
    const other = right.get(role);
    return (
      other !== undefined &&
      other.size === members.size &&
      [...members].every((member) => other.has(member))
    );
  });

const samePolicy = (left: Policy, right: Policy) =>
  left.etag === right.etag &&
  left.version === right.version &&
  sameBindings(left.bindings, right.bindings);

/** The bindings of `grants`, in role order of first appearance. */
const bindingsOf = (grants: ReadonlyArray<Grant>) => {
  const bindings = new Map<string, Set<string>>();
  for (const { role, member } of grants) {
    const members = bindings.get(role) ?? new Set<string>();
    members.add(member);
    bindings.set(role, members);
  }
  return bindings;
};

/** The canonical targets of one PR's draining foundation. */
const foundationTargets = (prNumber: number): ReadonlyArray<Target> => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid preview PR number");
  }
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  const { api, worker, "tasks-invoker": invoker } = resources.service_accounts;
  const emails = [api, worker, invoker];
  if (
    !emails.every((email) => email?.endsWith(domain)) ||
    new Set(emails).size !== emails.length ||
    !previewCloudTasksAgent.startsWith("serviceAccount:service-")
  ) {
    throw new Error("The preview account contract does not match");
  }
  const apiMember = `serviceAccount:${api}`;
  const workerMember = `serviceAccount:${worker}`;

  // Secret Manager names the secret by project number.
  const secret = `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(resources.environment_id, "database")}`;
  const account = `https://iam.googleapis.com/v1/projects/${previewSandboxProject}/serviceAccounts/${invoker}`;
  return [
    {
      parentId: previewDatabaseSecretLogicalIds.secret,
      getUrl: `${secret}${getSuffix}`,
      getMethod: "GET",
      setUrl: `${secret}${setSuffix}`,
      grants: [
        {
          logicalId: previewDatabaseSecretLogicalIds.accessors.api,
          role: secretAccessor,
          member: apiMember,
        },
        {
          logicalId: previewDatabaseSecretLogicalIds.accessors.worker,
          role: secretAccessor,
          member: workerMember,
        },
      ],
    },
    {
      parentId: previewAccountLogicalIds["tasks-invoker"],
      getUrl: `${account}${getSuffix}`,
      getMethod: "POST",
      setUrl: `${account}${setSuffix}`,
      grants: [
        {
          logicalId: previewQueueInvokerGrantLogicalIds.actAs.api,
          role: serviceAccountUser,
          member: apiMember,
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.actAs.worker,
          role: serviceAccountUser,
          member: workerMember,
        },
        {
          logicalId: previewQueueInvokerGrantLogicalIds.tokenCreator,
          role: tokenCreator,
          member: previewCloudTasksAgent,
        },
      ],
    },
  ];
};

/**
 * The one expected, unwritten grant that `next` adds to the written grants,
 * or undefined when `next` changes anything else.
 */
const addedGrant = (target: Target, state: TargetState, next: Policy) => {
  const written = target.grants.filter((g) => state.written.has(g.logicalId));
  return target.grants.find(
    (grant) =>
      !state.written.has(grant.logicalId) &&
      sameBindings(next.bindings, bindingsOf([...written, grant]))
  );
};

/**
 * A new stateful policy for one PR's first foundation deploy. Throws for an
 * invalid PR.
 */
export const previewFoundationPolicy = (
  prNumber: number
): PreviewFoundationPolicy => {
  const targets = foundationTargets(prNumber);
  const states = new Map<Target, TargetState>(
    targets.map((target) => [
      target,
      { etags: new Set(), written: new Set(), readBack: false },
    ])
  );
  let refused = false;
  // The one request the wrapper may still be completing.
  let inflight: object | undefined;

  const refuse = () => {
    refused = true;
    inflight = undefined;
    return undefined;
  };

  /** Hands out a single-use accept for the current request. */
  const step = (
    target: Target,
    validate: (text: string) => boolean,
    write?: { readonly logicalId: string; readonly body: string }
  ): PreviewFoundationPolicyStep => {
    const ticket = {};
    inflight = ticket;
    const accept = (text: string) => {
      if (refused || inflight !== ticket) {
        refuse();
        return false;
      }
      inflight = undefined;
      if (!validate(text)) {
        refuse();
        return false;
      }
      return true;
    };
    return write === undefined
      ? { parentId: target.parentId, accept }
      : {
          parentId: target.parentId,
          logicalId: write.logicalId,
          body: write.body,
          accept,
        };
  };

  const read = (target: Target, state: TargetState) =>
    step(target, (text) => {
      const policy = responsePolicy(text);
      if (policy === undefined) return false;
      if (state.policy === undefined) {
        // The fresh resource's policy: empty, at a never-seen etag.
        if (policy.bindings.size !== 0) return false;
        state.etags.add(policy.etag);
      } else if (!samePolicy(policy, state.policy)) {
        return false;
      }
      state.policy = policy;
      state.readBack = true;
      return true;
    });

  const write = (target: Target, state: TargetState, body: string) => {
    const current = state.policy;
    if (current === undefined || !state.readBack) return undefined;
    const request = Option.getOrUndefined(decodeSetBody(body));
    if (
      request === undefined ||
      request.policy.etag !== current.etag ||
      request.policy.version !== current.version
    ) {
      return undefined;
    }
    const next = policyOf(request.policy);
    if (next === undefined) return undefined;
    const grant = addedGrant(target, state, next);
    if (grant === undefined) return undefined;
    return step(
      target,
      (text) => {
        const policy = responsePolicy(text);
        if (
          policy === undefined ||
          state.etags.has(policy.etag) ||
          !sameBindings(policy.bindings, next.bindings)
        ) {
          return false;
        }
        state.etags.add(policy.etag);
        state.written.add(grant.logicalId);
        state.policy = policy;
        state.readBack = false;
        return true;
      },
      { logicalId: grant.logicalId, body: JSON.stringify(request) }
    );
  };

  const prepare = (
    input: PreviewFoundationPolicyRequest
  ): PreviewFoundationPolicyStep | undefined => {
    const request = Option.getOrUndefined(decodeRequest(input));
    if (refused || inflight !== undefined || request === undefined)
      return refuse();
    const target = targets.find(
      (entry) => request.url === entry.getUrl || request.url === entry.setUrl
    );
    const state = target && states.get(target);
    if (!target || !state) return refuse();
    return dispatch(request, target, state) ?? refuse();
  };

  const dispatch = (
    request: PreviewFoundationPolicyRequest,
    target: Target,
    state: TargetState
  ) => {
    if (request.url === target.getUrl) {
      return request.method === target.getMethod && request.body === ""
        ? read(target, state)
        : undefined;
    }
    return request.method === "POST"
      ? write(target, state, request.body)
      : undefined;
  };

  const settled = (target: Target, state: TargetState) =>
    state.policy !== undefined &&
    state.readBack &&
    state.written.size === target.grants.length &&
    sameBindings(state.policy.bindings, bindingsOf(target.grants))
      ? state.policy.etag
      : undefined;

  const confirmed = (): PreviewFoundationPolicyConfirmation | undefined => {
    if (refused || inflight !== undefined) return undefined;
    const etags = Array.from(states, ([target, state]) =>
      settled(target, state)
    );
    const [access, invoker] = etags;
    return access === undefined || invoker === undefined
      ? undefined
      : { access, invoker };
  };

  return { prepare, confirmed };
};
