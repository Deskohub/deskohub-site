import type { DotyposTable } from "@deskohub/dotypos";
import type { FaqOccupancyStats } from "@deskohub/workspace-backend/features/faq/backend/faq-occupancy";
import type { WorkspaceCalendarLimitation } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import type { ReservationRecord } from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";

import {
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { type Duration, Effect, Layer, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import {
  originOf,
  syntheticDatabaseUrl,
} from "./preview-cache-receiver.test-utils";

import {
  openScopedSession,
  requestFixtures,
} from "./preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "./preview-frontend-request-scope.server";
import { frontendWorld } from "./preview-frontend-session.test-utils";
import {
  apiEnv,
  previewCallerLayer,
} from "./preview-frontend-startup.test-utils";

const unusedRpc = () => Effect.die("unexpected rpc method");

interface PreviewInventoryOptions {
  readonly target: PreviewProofTarget;
  readonly tables?: readonly DotyposTable[];
  readonly reservations?: readonly ReservationRecord[];
  readonly limitations?: readonly WorkspaceCalendarLimitation[];
  readonly unavailable?: boolean;
  readonly delay?: Duration.Input;
  readonly occupancy?: FaqOccupancyStats;
  readonly onTables?: () => Promise<void>;
  readonly onReservations?: () => Promise<void>;
  readonly onLimitations?: () => Promise<void>;
}

/** An installed website and its own proof-checked API, with supplied public responses. */
export const publicApiPreviews = () => {
  const { disposables } = requestFixtures();

  return async (
    target: PreviewProofTarget,
    build: (
      path: `/${string}`
    ) => Layer.Layer<never, never, HttpRouter.HttpRouter>
  ) => {
    const world = frontendWorld(target);
    const routes = previewApiRoutes(
      {
        expected: target,
        env: apiEnv(target),
        databaseUrl: Redacted.make(syntheticDatabaseUrl),
      },
      build
    );
    const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
    world.provider.answer = (request) => server.handler(request);
    const fixture = await openScopedSession(world);
    disposables.push(async () => {
      await fixture.close();
      await server.dispose();
      await world.dispose();
    });
    return {
      origin: originOf(target),
      session: fixture.session,
      close: fixture.close,
      envelopes: world.envelopes,
    };
  };
};

/** Each deployed website gets its own authenticated public API and inventory. */
export const inventoryPreviews = () => {
  const open = publicApiPreviews();
  return async ({
    target,
    tables = [],
    reservations = [],
    limitations = [],
    unavailable = false,
    delay,
    occupancy,
    onTables,
    onReservations,
    onLimitations,
  }: PreviewInventoryOptions) => {
    return open(target, (path) =>
      RpcServer.layerHttp({
        group: ReservationAvailabilityRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            previewCallerLayer,
            ReservationAvailabilityRpcs.toLayer({
              "ReservationAvailability.query": unusedRpc,
              "ReservationAvailability.meetingStartTimes": unusedRpc,
              "ReservationAvailability.tableSlots": unusedRpc,
              "ReservationAvailability.meetingDates": unusedRpc,
              "ReservationAvailability.tables": () =>
                Effect.gen(function* () {
                  if (onTables) yield* Effect.promise(onTables);
                  if (delay) yield* Effect.sleep(delay);
                  if (unavailable) {
                    return yield* new ReservationAvailabilityUnavailable();
                  }
                  return tables;
                }),
              "ReservationAvailability.activeReservations": () =>
                Effect.gen(function* () {
                  if (onReservations) yield* Effect.promise(onReservations);
                  if (unavailable) {
                    return yield* new ReservationAvailabilityUnavailable();
                  }
                  return reservations;
                }),
              "ReservationAvailability.calendarLimitations": () =>
                Effect.gen(function* () {
                  if (onLimitations) yield* Effect.promise(onLimitations);
                  if (unavailable) {
                    return yield* new ReservationAvailabilityUnavailable();
                  }
                  return limitations;
                }),
              "ReservationAvailability.officeSeatCapacity": unusedRpc,
              "ReservationAvailability.faqOccupancy": () =>
                occupancy && !unavailable
                  ? Effect.succeed(occupancy)
                  : Effect.fail(new ReservationAvailabilityUnavailable()),
            }),
            WorkspaceRpcSerialization
          )
        )
      )
    );
  };
};
type InventoryPreview = Awaited<
  ReturnType<ReturnType<typeof publicApiPreviews>>
>;
export const runInInstalledPreview = async <A>(
  preview: InventoryPreview,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}${path}`),
    run
  );
  if (pending === undefined) {
    throw new Error("Expected installed preview request scope to open");
  }
  return await pending;
};

export const runInStalePreviewContinuation = async <A>(
  preview: InventoryPreview,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const trigger = Promise.withResolvers<void>();
  let continuation: Promise<A> | undefined;
  await runInInstalledPreview(preview, path, async () => {
    continuation = trigger.promise.then(() => run());
  });
  trigger.resolve();
  if (continuation === undefined) {
    throw new Error("Expected stale preview continuation to be scheduled");
  }
  return await continuation;
};
