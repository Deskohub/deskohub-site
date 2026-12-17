// Withdraws the direct IAM bindings from one canonical preview resource, for
// a protected main controller that holds the environment's Alchemy lease.
//
// This module alone selects a typed builder for a canonical sandbox policy.
// Callers cannot supply a URL or binding. One invocation reads the policy,
// and only when it is exactly the target's unconditional bindings at the
// etag the caller verified earlier, it asks `authorize` once and writes an
// empty policy under that etag, removing every binding at once. The write
// is never retried. Its answer and an independent readback must both show
// the empty policy at one new etag. Any doubt returns undefined. Only the
// new etag from Google leaves this module.

import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  admissionTarget,
  type PreviewAdmissionRevocationInput,
} from "./preview-admission-revocation";
import {
  deliveryTarget,
  type PreviewDeliveryRevocationInput,
} from "./preview-delivery-revocation";
import {
  type PreviewProviderInput,
  previewProviderHttp,
} from "./preview-provider-http";
import {
  type PreviewQueueRevocationInput,
  queueTarget,
} from "./preview-queue-revocation";

export interface PreviewIamRevocationInput extends PreviewProviderInput {
  /** The policy etag the caller verified, in canonical standard base64. */
  readonly policyEtag: string;
  /** Asked once, right before the write; only a literal true allows it. */
  readonly authorize: () => Promise<boolean>;
}

/** One canonical resource whose direct policy a revocation empties. */
interface PreviewIamRevocationResource {
  /** The resource's name; one invocation at a time may work on it. */
  readonly resource: string;
  readonly getMethod: "GET" | "POST";
  readonly getUrl: string;
  /** The exact body of a POST read; a read without one sends none. */
  readonly getBody?: string;
  readonly setUrl: string;
}

/** One canonical resource and the sole binding its policy must hold. */
export interface PreviewIamRevocationTarget
  extends PreviewIamRevocationResource {
  readonly role: string;
  readonly members: ReadonlySet<string>;
}

/** One canonical resource and every binding its policy must hold. */
export interface PreviewIamRevocationBindingsTarget
  extends PreviewIamRevocationResource {
  /** Each role's exact members; the policy holds one binding per role. */
  readonly bindings: ReadonlyMap<string, ReadonlySet<string>>;
}

type AnyTarget =
  | PreviewIamRevocationTarget
  | PreviewIamRevocationBindingsTarget;

/** Any target as its expected bindings by role. */
const expectedOf = (target: AnyTarget): PreviewIamRevocationBindingsTarget => {
  const { resource, getMethod, getUrl, getBody, setUrl } = target;
  const bindings =
    "bindings" in target
      ? target.bindings
      : new Map([[target.role, target.members]]);
  return { resource, getMethod, getUrl, getBody, setUrl, bindings };
};

class RevocationRefused extends Data.TaggedError("RevocationRefused")<{
  readonly message: string;
}> {}

const refused = () =>
  new RevocationRefused({ message: "Preview IAM revocation refused" });

const exact = { onExcessProperty: "error" } as const;

// Only an unconditional policy at version 1 or no version belongs here.
// Conditions, audit configs and any other key fail the exact decode.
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
type Policy = typeof policySchema.Type;

const decodePolicy = Schema.decodeUnknownOption(
  Schema.fromJsonString(policySchema),
  exact
);

/** The policy in a 200 answer's text, or undefined. */
const policyOf = (answer: {
  readonly status: number;
  readonly text: string;
}) =>
  answer.status === 200
    ? Option.getOrUndefined(decodePolicy(answer.text))
    : undefined;

/**
 * True when `policy` holds exactly the target's bindings: one binding per
 * expected role, in any order, each with exactly its members once each.
 */
const isExactBindings = (
  policy: Policy,
  { bindings: expected }: PreviewIamRevocationBindingsTarget
): boolean => {
  const bindings = policy.bindings ?? [];
  const roles = new Set(bindings.map(({ role }) => role));
  return (
    bindings.length === expected.size &&
    roles.size === expected.size &&
    bindings.every(({ role, members }) => {
      const wanted = expected.get(role);
      return (
        wanted !== undefined &&
        members.length === wanted.size &&
        new Set(members).size === wanted.size &&
        members.every((member) => wanted.has(member))
      );
    })
  );
};

const isEmpty = (policy: Policy) => (policy.bindings ?? []).length === 0;

/** True when the write answer is an empty policy at a new etag. */
const isEmptied = (
  written: Policy | undefined,
  policyEtag: string
): written is Policy =>
  written !== undefined && written.etag !== policyEtag && isEmpty(written);

const confirmedEmpty = (written: Policy, readback: Policy | undefined) =>
  readback !== undefined &&
  readback.etag === written.etag &&
  readback.version === written.version &&
  isEmpty(readback);

/** The empty policy to write under `current`'s etag and version. */
const emptyPolicyBody = (current: Policy) =>
  JSON.stringify({
    policy:
      current.version === undefined
        ? { etag: current.etag, bindings: [] }
        : { etag: current.etag, bindings: [], version: current.version },
  });

const isValidTarget = (target: PreviewIamRevocationBindingsTarget) =>
  target.resource.length > 0 &&
  target.getUrl.length > 0 &&
  target.setUrl.length > 0 &&
  target.bindings.size > 0 &&
  [...target.bindings].every(
    ([role, members]) =>
      role.length > 0 &&
      members.size > 0 &&
      [...members].every((member) => member.length > 0)
  ) &&
  (target.getBody === undefined ||
    (target.getBody.length > 0 && target.getMethod === "POST"));

// A resource while one invocation in this process is working on it.
const inflight = new Set<string>();

const prepare = <I extends PreviewIamRevocationInput>(
  input: I,
  targetOf: (input: I) => AnyTarget | undefined
) => {
  const { policyEtag, authorize } = input;
  const named = targetOf(input);
  const target = named === undefined ? undefined : expectedOf(named);
  const http = previewProviderHttp(input, refused);
  if (
    target === undefined ||
    !isValidTarget(target) ||
    http === undefined ||
    !isIamPolicyEtag(policyEtag) ||
    !(authorize instanceof Function)
  ) {
    return undefined;
  }
  return { target, http, policyEtag, authorize };
};

type Prepared = NonNullable<ReturnType<typeof prepare>>;

const revoke = Effect.fn("PreviewIamRevocation.revoke")(function* ({
  target,
  http,
  policyEtag,
  authorize,
}: Prepared) {
  const refuse = Effect.fail(refused());
  const read = http
    .exchange(target.getMethod, target.getUrl, target.getBody)
    .pipe(Effect.map(policyOf));

  const current = yield* read;
  if (
    current === undefined ||
    current.etag !== policyEtag ||
    !isExactBindings(current, target)
  ) {
    return yield* refuse;
  }

  yield* http.permission(authorize);
  const written = policyOf(
    yield* http.exchange("POST", target.setUrl, emptyPolicyBody(current))
  );
  if (!isEmptied(written, policyEtag)) return yield* refuse;

  if (!confirmedEmpty(written, yield* read)) return yield* refuse;
  return written.etag;
});

/**
 * Removes all of the target's bindings in one write, conditioned on
 * `policyEtag`, from the resource `targetOf` names for `input`; `targetOf` may throw or return
 * undefined to refuse. Returns the resource's new, read-back policy etag,
 * or undefined when anything about the input, the policy, permission or
 * Google's answers is in doubt, or while another invocation in this
 * process works on the same resource. Never throws and never retries; an
 * undefined result after authorization means the outcome is unknown and the
 * caller must read the policy again.
 */
const revokePreviewIamBinding = async <I extends PreviewIamRevocationInput>(
  input: I,
  targetOf: (input: I) => AnyTarget | undefined
): Promise<string | undefined> => {
  let claimed: string | undefined;
  try {
    const prepared = prepare(input, targetOf);
    if (prepared === undefined || inflight.has(prepared.target.resource)) {
      return undefined;
    }
    claimed = prepared.target.resource;
    inflight.add(claimed);
    return await Effect.runPromise(
      revoke(prepared).pipe(Effect.catchCause(() => Effect.undefined))
    );
  } catch {
    return undefined;
  } finally {
    if (claimed !== undefined) inflight.delete(claimed);
  }
};

/**
 * Removes one admission grant of `deploymentId` to the PR's preview API,
 * conditioned on `policyEtag`: with `frontend`, the deployment principal's
 * sole Workload Identity binding on the PR's frontend invoker; with `api`,
 * the frontend invoker's sole invoker binding on the PR's API service.
 * Both require a canonical deployment ID. Returns the resource's new,
 * read-back policy etag, or undefined when anything about the input, the
 * policy, permission or Google's answers is in doubt. Never throws and
 * never retries; an undefined result after authorization means the outcome
 * is unknown and the caller must read the policy again.
 */
export const revokePreviewAdmission = (
  input: PreviewAdmissionRevocationInput
): Promise<string | undefined> =>
  revokePreviewIamBinding(input, admissionTarget);

/**
 * Removes the whole direct enqueue binding of `topic`'s runtimes from the
 * PR's canonical sandbox queue, conditioned on `policyEtag`. Returns the
 * queue's new, read-back policy etag, or undefined when anything about the
 * input, the policy, permission or Google's answers is in doubt. Never
 * throws and never retries; an undefined result after authorization means
 * the outcome is unknown and the caller must read the policy again.
 */
export const revokePreviewQueueGrants = (
  input: PreviewQueueRevocationInput
): Promise<string | undefined> => revokePreviewIamBinding(input, queueTarget);

/**
 * Removes every direct grant that delivers work to the PR's preview from one
 * canonical resource in one write, conditioned on `policyEtag`:
 * `tasks-worker` and `scheduler-worker` drop their own invoker's sole
 * `roles/run.invoker` binding on the worker service; `database` drops both
 * runtimes' accessor grants on the database secret; `tasks-invoker` drops
 * both runtimes' `roles/iam.serviceAccountUser` grants and the Cloud Tasks
 * service agent's `roles/iam.serviceAccountTokenCreator` grant on the tasks
 * invoker. The policy must hold exactly those bindings. Returns the
 * resource's new, read-back policy etag, or undefined when anything about
 * the input, the policy, permission or Google's answers is in doubt. Never
 * throws and never retries; an undefined result after authorization means
 * the outcome is unknown and the caller must read the policy again.
 */
export const revokePreviewDelivery = (
  input: PreviewDeliveryRevocationInput
): Promise<string | undefined> =>
  revokePreviewIamBinding(input, deliveryTarget);
