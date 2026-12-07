import { createHmac, timingSafeEqual } from "node:crypto";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { and, eq, isNull, lte } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { manualInvoiceCreationRequests } from "../../../db/schema";
import {
  type AccountingSnapshotKeyError,
  AccountingSnapshotKeyService,
} from "../accounting-snapshot-key.service";

type ManualInvoiceCreationClaim =
  | { readonly kind: "claimed" }
  | { readonly kind: "completed" }
  | { readonly kind: "in-progress" }
  | { readonly kind: "mismatch" };

export class ManualInvoiceCreationRequestError extends Data.TaggedError(
  "ManualInvoiceCreationRequestError"
)<{ readonly message: string }> {}

interface IManualInvoiceCreationRequests {
  readonly claim: (input: {
    readonly invoiceId: InvoiceId;
    readonly normalizedRequestJson: string;
  }) => Effect.Effect<
    ManualInvoiceCreationClaim,
    AccountingSnapshotKeyError | EffectDrizzleQueryError
  >;
  readonly complete: (
    invoiceId: InvoiceId
  ) => Effect.Effect<
    void,
    ManualInvoiceCreationRequestError | EffectDrizzleQueryError
  >;
}

export class ManualInvoiceCreationRequests extends Context.Service<
  ManualInvoiceCreationRequests,
  IManualInvoiceCreationRequests
>()("@deskohub-workspace/accounting/ManualInvoiceCreationRequests") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const keys = yield* AccountingSnapshotKeyService;

      const claim: IManualInvoiceCreationRequests["claim"] = Effect.fn(
        function* (input) {
          const activeKey = yield* keys.getActive;
          const requestDigest = getManualInvoiceCreationRequestDigest(
            input.normalizedRequestJson,
            activeKey.secret
          );
          const claimedAt = Temporal.Now.instant();
          const inserted = yield* db
            .insert(manualInvoiceCreationRequests)
            .values({
              invoiceId: input.invoiceId,
              keyId: activeKey.id,
              requestDigest,
              claimedAt,
            })
            .onConflictDoNothing()
            .returning({ invoiceId: manualInvoiceCreationRequests.invoiceId });
          if (inserted.length > 0) return { kind: "claimed" } as const;

          const [existing] = yield* db
            .select({
              keyId: manualInvoiceCreationRequests.keyId,
              requestDigest: manualInvoiceCreationRequests.requestDigest,
              completedAt: manualInvoiceCreationRequests.completedAt,
            })
            .from(manualInvoiceCreationRequests)
            .where(eq(manualInvoiceCreationRequests.invoiceId, input.invoiceId))
            .limit(1);
          if (!existing) return { kind: "in-progress" } as const;

          const existingKey = yield* keys.getById(existing.keyId);
          const retryDigest = getManualInvoiceCreationRequestDigest(
            input.normalizedRequestJson,
            existingKey.secret
          );
          if (!requestDigestsEqual(existing.requestDigest, retryDigest)) {
            return { kind: "mismatch" } as const;
          }
          if (existing.completedAt !== null) {
            return { kind: "completed" } as const;
          }

          const reclaimed = yield* db
            .update(manualInvoiceCreationRequests)
            .set({ claimedAt })
            .where(
              and(
                eq(manualInvoiceCreationRequests.invoiceId, input.invoiceId),
                eq(
                  manualInvoiceCreationRequests.requestDigest,
                  existing.requestDigest
                ),
                isNull(manualInvoiceCreationRequests.completedAt),
                lte(
                  manualInvoiceCreationRequests.claimedAt,
                  claimedAt.subtract({ minutes: 1 })
                )
              )
            )
            .returning({ invoiceId: manualInvoiceCreationRequests.invoiceId });
          return reclaimed.length > 0
            ? ({ kind: "claimed" } as const)
            : ({ kind: "in-progress" } as const);
        },
        (effect) => effect.pipe(Effect.withTracerEnabled(false))
      );

      const complete = Effect.fn("ManualInvoiceCreationRequests.complete")(
        (invoiceId: InvoiceId) =>
          db
            .update(manualInvoiceCreationRequests)
            .set({ completedAt: Temporal.Now.instant() })
            .where(
              and(
                eq(manualInvoiceCreationRequests.invoiceId, invoiceId),
                isNull(manualInvoiceCreationRequests.completedAt)
              )
            )
            .returning({ invoiceId: manualInvoiceCreationRequests.invoiceId })
            .pipe(
              Effect.flatMap((rows) =>
                rows.length > 0
                  ? Effect.void
                  : new ManualInvoiceCreationRequestError({
                      message:
                        "The claimed invoice creation request could not be completed.",
                    })
              )
            )
      );

      return {
        claim,
        complete,
      } satisfies IManualInvoiceCreationRequests;
    })
  );

  /** Over the caller's database and the environment's keys. */
  static LiveOverDatabase = this.Default.pipe(
    Layer.provide(AccountingSnapshotKeyService.Default)
  );
  static Live = this.LiveOverDatabase.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}

export const getManualInvoiceCreationRequestDigest = (
  normalizedRequestJson: string,
  secret: string
) =>
  createHmac("sha256", secret)
    .update(normalizedRequestJson, "utf8")
    .digest("base64url");

const requestDigestsEqual = (left: string, right: string) => {
  const leftBytes = Buffer.from(left, "base64url");
  const rightBytes = Buffer.from(right, "base64url");
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
};
