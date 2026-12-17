// Withdraws one direct IAM binding from one canonical preview resource, for
// a protected main controller that holds the environment's Alchemy lease.
//
// This module alone selects a typed builder for a canonical sandbox policy.
// Callers cannot supply a URL or binding. One invocation reads the policy,
// and only when it is exactly that unconditional binding at the etag the
// caller verified earlier, it asks `authorize` once and writes an empty
// policy under that etag. The write is never retried. Its answer and an
// independent readback must both show the empty policy at one new etag. Any
// doubt returns undefined. Only the new etag from Google leaves
// this module.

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

/** One canonical resource and the sole binding its policy must hold. */
export interface PreviewIamRevocationTarget {
  /** The resource's name; one invocation at a time may work on it. */
  readonly resource: string;
  readonly getMethod: "GET" | "POST";
  readonly getUrl: string;
  /** The exact body of a POST read; a read without one sends none. */
  readonly getBody?: string;
  readonly setUrl: string;
  readonly role: string;
  readonly members: ReadonlySet<string>;
}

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

/** True when `policy` is exactly the target's one binding. */
const isSoleBinding = (
  policy: Policy,
  { role, members }: PreviewIamRevocationTarget
): boolean => {
  const bindings = policy.bindings ?? [];
  const [binding] = bindings;
  return (
    bindings.length === 1 &&
    binding !== undefined &&
    binding.role === role &&
    binding.members.length === members.size &&
    new Set(binding.members).size === members.size &&
    binding.members.every((member) => members.has(member))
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

const isValidTarget = (target: PreviewIamRevocationTarget) =>
  target.resource.length > 0 &&
  target.getUrl.length > 0 &&
  target.setUrl.length > 0 &&
  target.role.length > 0 &&
  target.members.size > 0 &&
  (target.getBody === undefined ||
    (target.getBody.length > 0 && target.getMethod === "POST"));

// A resource while one invocation in this process is working on it.
const inflight = new Set<string>();

const prepare = <I extends PreviewIamRevocationInput>(
  input: I,
  targetOf: (input: I) => PreviewIamRevocationTarget | undefined
) => {
  const { policyEtag, authorize } = input;
  const target = targetOf(input);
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
    !isSoleBinding(current, target)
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
 * Removes the target's whole binding, conditioned on `policyEtag`, from the
 * resource `targetOf` names for `input`; `targetOf` may throw or return
 * undefined to refuse. Returns the resource's new, read-back policy etag,
 * or undefined when anything about the input, the policy, permission or
 * Google's answers is in doubt, or while another invocation in this
 * process works on the same resource. Never throws and never retries; an
 * undefined result after authorization means the outcome is unknown and the
 * caller must read the policy again.
 */
const revokePreviewIamBinding = async <I extends PreviewIamRevocationInput>(
  input: I,
  targetOf: (input: I) => PreviewIamRevocationTarget | undefined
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
