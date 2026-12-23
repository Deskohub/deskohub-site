import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { ImageDigest, WorkspaceWorkload } from "../config/stack-config";
import { describeStatus } from "../google-api";
import type { ObservedService } from "../readback";

/** The live platform could not be read, so nothing about it is known. */
export class ReleaseReadbackUnavailable extends Data.TaggedError(
  "ReleaseReadbackUnavailable"
)<{
  /** The Cloud Run resource name that was read. */
  readonly resource: string;
  /** The HTTP status, or null when no response arrived. */
  readonly status: number | null;
  readonly reason: string;
}> {
  override get message() {
    return `Could not read ${this.resource} from Cloud Run (${describeStatus(this.status)}): ${this.reason}. Its live state is unknown.`;
  }
}

/** One Cloud Run revision as the platform reports it. */
export interface ObservedRevision {
  readonly revision: string;
  /** The digest Cloud Run resolved for the serving container, if any. */
  readonly imageDigest: ImageDigest | null;
  /** The revision's Ready condition succeeded. */
  readonly ready: boolean;
}

/**
 * Independent readback of the release-owned Cloud Run services. It reads
 * the live platform, never the apply tool's own result, so a stale or
 * interrupted apply shows up as drift instead of passing.
 */
export class ReleaseServiceReadback extends Context.Service<
  ReleaseServiceReadback,
  {
    /** The live service of one workload, or null while it does not exist. */
    readonly service: (
      workload: WorkspaceWorkload
    ) => Effect.Effect<ObservedService | null, ReleaseReadbackUnavailable>;
    /** One API service revision, or null when Cloud Run has none by that name. */
    readonly revision: (
      revision: string
    ) => Effect.Effect<ObservedRevision | null, ReleaseReadbackUnavailable>;
  }
>()("@deskohub/workspace-infrastructure/ReleaseServiceReadback") {}

/**
 * The image registry did not answer usably, so whether the pins hold is
 * unknown. Every pin operation is idempotent and safe to run again.
 */
export class ReleaseImagePinsUnavailable extends Data.TaggedError(
  "ReleaseImagePinsUnavailable"
)<{
  readonly operation: "list" | "pin" | "unpin";
  /** The HTTP status, or null when no response arrived. */
  readonly status: number | null;
  readonly reason: string;
}> {
  override get message() {
    return `The image registry could not ${this.operation} rollback pins (${describeStatus(this.status)}): ${this.reason}. Pinning is safe to run again.`;
  }
}

/** The registry no longer holds an image with this digest. */
export class ReleaseImageMissing extends Data.TaggedError(
  "ReleaseImageMissing"
)<{
  readonly imageDigest: ImageDigest;
}> {
  override get message() {
    return `The image registry no longer holds ${this.imageDigest}, so no release can run it. Release a newly built image instead.`;
  }
}

/** One rollback pin: the digest its tag name pins, and whether it holds. */
export interface ReleaseImagePin {
  readonly imageDigest: ImageDigest;
  /** The tag still tags the image its name pins; a moved tag protects nothing. */
  readonly holds: boolean;
}

/**
 * Rollback pins in the release image registry. Cleanup keeps every image
 * tagged `pinned-<digest hex>`, so a pinned image survives retention however
 * long it serves. A pin's tag is named by its digest and never moves.
 */
export class ReleaseImagePins extends Context.Service<
  ReleaseImagePins,
  {
    /** Every rollback pin in the registry. */
    readonly list: Effect.Effect<
      ReadonlyArray<ReleaseImagePin>,
      ReleaseImagePinsUnavailable
    >;
    /** Tag the image as pinned; a pin that already exists counts as made. */
    readonly pin: (
      imageDigest: ImageDigest
    ) => Effect.Effect<void, ReleaseImageMissing | ReleaseImagePinsUnavailable>;
    /** Delete the pin's tag, never the image; a missing pin counts as gone. */
    readonly unpin: (
      imageDigest: ImageDigest
    ) => Effect.Effect<void, ReleaseImagePinsUnavailable>;
  }
>()("@deskohub/workspace-infrastructure/ReleaseImagePins") {}

/**
 * One run of the stack under the writer lock. `deploy` changes resources;
 * `plan` only previews them. A fenced run declares the release-owned
 * services only from the record at exactly `generation`; a plain run
 * (`generation` null) re-declares the current record.
 */
export interface StackApplyRequest {
  readonly action: "deploy" | "plan";
  readonly scope?: "foundation" | "candidate" | "absence";
  /**
   * Declare no webhooks service or domain mapping: a restore to a baseline
   * that served before the webhooks service existed removes it again.
   */
  readonly withoutWebhooks?: boolean;
  readonly generation: number | null;
  /** The writer's secret token; the stack refuses to run without it. */
  readonly writer: Redacted.Redacted<string>;
}

/**
 * The stack run did not finish. `not-started` means it failed while
 * planning or before the deploy process existed, so no resource the stack
 * declares changed; `unknown` means a deploy may have changed resources
 * before it failed.
 */
export class ReleaseServiceApplyFailed extends Data.TaggedError(
  "ReleaseServiceApplyFailed"
)<{
  readonly generation: number | null;
  readonly outcome: "not-started" | "unknown";
  readonly reason: string;
}> {
  override get message() {
    return this.outcome === "not-started"
      ? `${this.reason}. The deploy never started, so no resource changed. Fix the cause shown above. Then run "bun run release status": if a traffic change is pending, finish it with "bun run release recover"; if releases are locked, follow "A release that stays locked" in the verify-production-deploy-rollback skill; otherwise release again.`
      : `${this.reason}. The deploy had started, so some resources may have changed and the release lock stays in doubt. The production workflow rolls back a failed promotion itself; after any other failure, follow "A release that stays locked" in the verify-production-deploy-rollback skill.`;
  }
}

/**
 * Runs the stack for one request. A fenced run refuses a record at any
 * other generation, and applying the same generation again is idempotent.
 */
export class ReleaseServiceApply extends Context.Service<
  ReleaseServiceApply,
  {
    readonly apply: (
      request: StackApplyRequest
    ) => Effect.Effect<void, ReleaseServiceApplyFailed>;
  }
>()("@deskohub/workspace-infrastructure/ReleaseServiceApply") {}
