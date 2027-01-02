import "server-only";

import type { LiveFlagRead } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-classification";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { getCache } from "@vercel/functions";
import { Clock, Effect, Option, Schema } from "effect";
import { cacheLife } from "next/cache";
import { env } from "@/env";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { catchRecoverableCause } from "@/shared/backend/workspace-effect";
import { byStage } from "@/shared/deployment/deployment-stage";

const refreshSeconds = 60;
const cacheKey = "global-flag-values";
const globalValues = Schema.Record(
  Schema.Literals(postHogFeatureFlags.keys),
  Schema.Boolean
);
const entrySchema = Schema.Struct({ readAt: Schema.Int, values: globalValues });
const decodeEntry = Schema.decodeUnknownOption(entrySchema, {
  onExcessProperty: "error",
});
const isGlobal = Schema.is(globalValues);

/**
 * A cold production instance may reuse a complete public answer from the
 * same deployment. The clock starts before the lookup, including on misses.
 * The in-process Next cache remains the first stop on warm instances.
 */
export const shareGlobalFeatureFlags = (
  live: LiveFlagRead,
  onConfirmedRead?: (readAt: number) => void
): LiveFlagRead => {
  const {
    VERCEL_DEPLOYMENT_ID: deployment,
    POSTHOG_API_HOST: host,
    POSTHOG_PROJECT_ID: project,
  } = env;
  if (
    env.WORKSPACE_RUNTIME_HOST === "container" ||
    !deployment ||
    !host ||
    !project ||
    !byStage(env.VERCEL_ENV, { production: true, otherwise: false }) ||
    postHogRuntimeConfig.featureFlagOverrides
  )
    return live;

  const namespace = `workspace-flags:${deployment}:${new URL(host).host}:${project}`;
  return Effect.Do.pipe(
    Effect.bind("readAt", () => Clock.currentTimeMillis),
    Effect.bind("cached", () => readGlobalFlags(namespace)),
    Effect.flatMap(({ cached, readAt }) => {
      if (cached) {
        onConfirmedRead?.(cached.readAt);
        return Effect.succeed({ constants: cached.values, accountTargets: {} });
      }
      return live.pipe(
        Effect.tap(storeGlobalFlags(namespace, readAt, onConfirmedRead))
      );
    })
  );
};

const readGlobalFlags = (namespace: string) =>
  cacheOperation(() => getCache({ namespace }).get(cacheKey)).pipe(
    Effect.map(decodeEntry),
    Effect.flatMap((entry) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (Option.isNone(entry)) return undefined;
        const remaining = remainingSeconds(entry.value.readAt, now);
        if (!remaining) return undefined;
        cacheLife({ revalidate: remaining });
        return entry.value;
      })
    ),
    Effect.withSpan("workspaceFlags.readGlobalCache")
  );

const storeGlobalFlags =
  (
    namespace: string,
    readAt: number,
    onConfirmedRead?: (readAt: number) => void
  ) =>
  ({ constants, accountTargets }: Effect.Success<LiveFlagRead>) => {
    if (Object.keys(accountTargets).length || !isGlobal(constants))
      return Effect.void;
    onConfirmedRead?.(readAt);
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const ttl = remainingSeconds(readAt, now);
        if (!ttl) return Effect.void;
        return cacheOperation(() =>
          getCache({ namespace }).set(
            cacheKey,
            { readAt, values: constants },
            { ttl }
          )
        );
      }),
      Effect.withSpan("workspaceFlags.storeGlobalCache")
    );
  };

// Round down. A hit with less than one whole second left is a miss.
const remainingSeconds = (readAt: number, now: number) =>
  readAt > now
    ? 0
    : Math.max(0, refreshSeconds - Math.ceil((now - readAt) / 1000));

/** Use the same prerender-safe epoch clock as the classification. */
export const remainingFlagLifetime = (readAt: number) =>
  remainingSeconds(readAt, performance.timeOrigin + performance.now());

// The SDK has no AbortSignal option. Bound both waits without retrying
// or turning an unavailable cache into a failed flag decision.
const cacheOperation = <A>(operation: () => Promise<A>) =>
  Effect.promise(operation).pipe(
    Effect.timeout("75 millis"),
    catchRecoverableCause(() => Effect.undefined)
  );
