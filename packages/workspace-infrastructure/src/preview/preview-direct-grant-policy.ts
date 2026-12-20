// The direct IAM policy writes of a first preview deploy, as the installed
// Alchemy `IAM.Member` provider sends them: read the policy, write it back
// under its etag with one more binding member, then read it back.
//
// A protected HTTP wrapper asks `prepare` about each IAM policy request
// before sending it and passes every 200 response text to `accept`. A policy
// only allows exact getIamPolicy and setIamPolicy requests on its own
// targets, one request at a time. Each target starts from a fresh empty
// policy, and every write adds one expected, as-yet-unwritten grant under
// the current etag. A target may pin the etag of that fresh empty policy and
// name the exact body of a body-style read, such as Cloud Tasks'. A pinned
// target may also name the grants its fresh policy already holds; its first
// read must show exactly those, and every write must keep them. The
// response, at a never-seen etag, and an exact readback at that etag confirm
// each write. Any doubt refuses the request, and the policy refuses
// everything after its first refusal.

import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** An IAM policy request exactly as the provider's fetch built it. */
export interface PreviewIamPolicyRequest {
  /** The literal `new Request(...).url`. */
  readonly url: string;
  readonly method: string;
  /** The raw request body, or an empty string. */
  readonly body: string;
}

/** What the wrapper may send for one allowed request. */
export interface PreviewIamPolicyStep {
  /** Logical ID of the resource whose policy the request reads or writes. */
  readonly parentId: string;
  /** Logical ID of the one grant a write adds; absent for a read. */
  readonly logicalId?: string;
  /** The validated JSON body to send; absent when the request has none. */
  readonly body?: string;
  /** Validates a 200 response's text; false refuses the whole operation. */
  readonly accept: (text: string) => boolean;
}

/** One unconditional role-to-member grant, under its Alchemy logical ID. */
export interface PreviewDirectGrant {
  readonly logicalId: string;
  readonly role: string;
  readonly member: string;
}

/** One resource whose direct policy receives exactly `grants`. */
export interface PreviewDirectGrantTarget {
  readonly parentId: string;
  readonly getUrl: string;
  readonly getMethod: "GET" | "POST";
  /** The exact body of a POST read; a read without one sends none. */
  readonly getBody?: string;
  readonly setUrl: string;
  /** The etag the first read must show; any never-seen etag without it. */
  readonly freshEtag?: string;
  /**
   * Grants the policy at the pinned `freshEtag` already holds, exactly and
   * unconditionally. Every write keeps them. Requires `freshEtag`.
   */
  readonly existingGrants?: ReadonlyArray<PreviewDirectGrant>;
  readonly grants: ReadonlyArray<PreviewDirectGrant>;
}

/** A parent's policy as last read back: its etag and grants, in order. */
export interface PreviewDirectGrantReadBack {
  readonly etag: string;
  /**
   * Logical IDs of the grants the policy holds, existing ones first, in
   * target order.
   */
  readonly grants: ReadonlyArray<string>;
}

export interface PreviewDirectGrantPolicy {
  /** Every parent has actually been read as empty, before the first write. */
  readonly allEmpty: () => boolean;
  /**
   * Every parent has actually been read with exactly its existing grants,
   * or empty without them, before the first write.
   */
  readonly allFresh: () => boolean;
  /** A parent's last readback, once all of its expected grants settled. */
  readonly settledEtag: (parentId: string) => string | undefined;
  /**
   * A parent's last read-back policy. Before its first read, a parent with
   * a pinned `freshEtag` is that empty policy. Undefined after a refusal,
   * before an unpinned parent's first read and while a write awaits its
   * readback.
   */
  readonly readBack: (
    parentId: string
  ) => PreviewDirectGrantReadBack | undefined;
  readonly prepare: (
    input: PreviewIamPolicyRequest
  ) => PreviewIamPolicyStep | undefined;
  /** Each target's final etag, in target order, once all read back exactly. */
  readonly confirmed: () => ReadonlyArray<string> | undefined;
}

// The provider asks for version 3 so conditional bindings would show.
const getSuffix = ":getIamPolicy?options.requestedPolicyVersion=3";
const setSuffix = ":setIamPolicy";

/** The provider's getIamPolicy and setIamPolicy URLs of one resource URL. */
export const previewIamPolicyUrls = (resourceUrl: string) => ({
  getUrl: `${resourceUrl}${getSuffix}`,
  setUrl: `${resourceUrl}${setSuffix}`,
});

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
const bindingsOf = (grants: ReadonlyArray<PreviewDirectGrant>) => {
  const bindings = new Map<string, Set<string>>();
  for (const { role, member } of grants) {
    const members = bindings.get(role) ?? new Set<string>();
    members.add(member);
    bindings.set(role, members);
  }
  return bindings;
};

const existingOf = (target: PreviewDirectGrantTarget) =>
  target.existingGrants ?? [];

/** The grants a policy holds: the existing ones, then those written. */
const heldGrants = (target: PreviewDirectGrantTarget, state: TargetState) => [
  ...existingOf(target),
  ...target.grants.filter((g) => state.written.has(g.logicalId)),
];

/**
 * The one expected, unwritten grant that `next` adds to the held grants,
 * or undefined when `next` changes anything else.
 */
const addedGrant = (
  target: PreviewDirectGrantTarget,
  state: TargetState,
  next: Policy
) => {
  const held = heldGrants(target, state);
  return target.grants.find(
    (grant) =>
      !state.written.has(grant.logicalId) &&
      sameBindings(next.bindings, bindingsOf([...held, grant]))
  );
};

const validTarget = (target: PreviewDirectGrantTarget) =>
  target.getUrl.length > 0 &&
  target.setUrl.length > 0 &&
  target.parentId.length > 0 &&
  target.grants.length > 0 &&
  (target.freshEtag === undefined || isIamPolicyEtag(target.freshEtag)) &&
  (target.existingGrants === undefined ||
    (target.freshEtag !== undefined && target.existingGrants.length > 0)) &&
  (target.getBody === undefined ||
    (target.getBody.length > 0 && target.getMethod === "POST"));

/** Throws unless targets and grants are distinct and fully named. */
const checkTargets = (targets: ReadonlyArray<PreviewDirectGrantTarget>) => {
  const urls = targets.flatMap((t) => [t.getUrl, t.setUrl]);
  const parents = targets.map((t) => t.parentId);
  const grants = targets.flatMap((t) => [...existingOf(t), ...t.grants]);
  const edges = targets.flatMap((t) =>
    [...existingOf(t), ...t.grants].map(
      (g) => `${t.parentId} ${g.role} ${g.member}`
    )
  );
  if (
    targets.length === 0 ||
    !targets.every(validTarget) ||
    grants.some((g) => !g.logicalId || !g.role || !g.member) ||
    new Set(urls).size !== urls.length ||
    new Set(parents).size !== parents.length ||
    new Set(grants.map((g) => g.logicalId)).size !== grants.length ||
    new Set(edges).size !== edges.length
  ) {
    throw new Error("Invalid preview direct grant targets");
  }
};

/**
 * A new stateful policy that allows exactly `targets`' grants, each written
 * once onto a fresh empty policy. Throws for duplicate or empty targets.
 */
export const previewDirectGrantPolicy = (
  targets: ReadonlyArray<PreviewDirectGrantTarget>
): PreviewDirectGrantPolicy => {
  checkTargets(targets);
  const states = new Map<PreviewDirectGrantTarget, TargetState>(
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
    target: PreviewDirectGrantTarget,
    validate: (text: string) => boolean,
    send: { readonly logicalId?: string; readonly body?: string } = {}
  ): PreviewIamPolicyStep => {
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
    return { parentId: target.parentId, ...send, accept };
  };

  const read = (target: PreviewDirectGrantTarget, state: TargetState) =>
    step(
      target,
      (text) => {
        const policy = responsePolicy(text);
        if (policy === undefined) return false;
        if (state.policy === undefined) {
          // The fresh resource's policy: exactly its existing grants, or
          // empty, at its pinned or a never-seen etag.
          if (
            !sameBindings(policy.bindings, bindingsOf(existingOf(target))) ||
            (target.freshEtag !== undefined && policy.etag !== target.freshEtag)
          )
            return false;
          state.etags.add(policy.etag);
        } else if (!samePolicy(policy, state.policy)) {
          return false;
        }
        state.policy = policy;
        state.readBack = true;
        return true;
      },
      target.getBody === undefined ? {} : { body: target.getBody }
    );

  const write = (
    target: PreviewDirectGrantTarget,
    state: TargetState,
    body: string
  ) => {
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
    input: PreviewIamPolicyRequest
  ): PreviewIamPolicyStep | undefined => {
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
    request: PreviewIamPolicyRequest,
    target: PreviewDirectGrantTarget,
    state: TargetState
  ) => {
    if (request.url === target.getUrl) {
      return request.method === target.getMethod &&
        request.body === (target.getBody ?? "")
        ? read(target, state)
        : undefined;
    }
    return request.method === "POST"
      ? write(target, state, request.body)
      : undefined;
  };

  const settled = (target: PreviewDirectGrantTarget, state: TargetState) =>
    state.policy !== undefined &&
    state.readBack &&
    state.written.size === target.grants.length &&
    sameBindings(
      state.policy.bindings,
      bindingsOf([...existingOf(target), ...target.grants])
    )
      ? state.policy.etag
      : undefined;

  const confirmed = (): ReadonlyArray<string> | undefined => {
    if (refused || inflight !== undefined) return undefined;
    const etags: string[] = [];
    for (const [target, state] of states) {
      const current = settled(target, state);
      if (current === undefined) return undefined;
      etags.push(current);
    }
    return etags;
  };

  const settledEtag = (parentId: string) => {
    if (refused) return;
    for (const [target, state] of states) {
      if (target.parentId === parentId) return settled(target, state);
    }
    return undefined;
  };
  const readBack = (
    parentId: string
  ): PreviewDirectGrantReadBack | undefined => {
    if (refused) return;
    for (const [target, state] of states) {
      if (target.parentId !== parentId) continue;
      if (state.policy === undefined) {
        return target.freshEtag === undefined
          ? undefined
          : Object.freeze({
              etag: target.freshEtag,
              grants: Object.freeze(existingOf(target).map((g) => g.logicalId)),
            });
      }
      if (!state.readBack) return;
      return Object.freeze({
        etag: state.policy.etag,
        grants: Object.freeze(
          heldGrants(target, state).map((g) => g.logicalId)
        ),
      });
    }
    return undefined;
  };
  const allEmpty = () =>
    !refused &&
    inflight === undefined &&
    [...states.values()].every(
      (state) =>
        state.policy?.bindings.size === 0 &&
        state.readBack &&
        state.written.size === 0
    );
  const allFresh = () =>
    !refused &&
    inflight === undefined &&
    [...states].every(
      ([target, state]) =>
        state.policy !== undefined &&
        state.readBack &&
        state.written.size === 0 &&
        sameBindings(state.policy.bindings, bindingsOf(existingOf(target)))
    );
  return { prepare, confirmed, settledEtag, readBack, allEmpty, allFresh };
};
