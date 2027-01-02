import { describe, expect, test } from "bun:test";
import type { AdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  layerCallerContextClient,
  ReservationPricingRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import {
  ordinaryHostStatement,
  refusedHosts,
} from "../../shared/preview-host-markers.test-utils";
import { configured } from "../../shared/preview-runtime.test-utils";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import type { WorkspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import { openAdvertisedPriceState } from "../checkout/backend/checkout/advertised-price-state";
import { releasedWhile } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { ReservationPricingRpcHandlers } from "./pricing-rpc-handlers";

const sealedKeys = `ordinary:${Buffer.alloc(32, 7).toString("base64url")}`;

const tomorrow = plainDateStringSchema.make(
  Temporal.Now.plainDateISO(workspaceSiteConstants.location.timeZone)
    .add({ days: 1 })
    .toString()
);
const cowork = {
  locale: "en-US",
  reservation: {
    kind: "cowork",
    details: {
      kind: "cowork",
      entryTier: "basic",
      coffee: false,
      date: tomorrow,
    },
  },
} satisfies AdvertisedPriceRequest;
const office = {
  locale: "en-US",
  reservation: {
    kind: "office",
    details: {
      kind: "office",
      seats: 2,
      startsOn: tomorrow,
      endsOn: tomorrow,
    },
  },
} satisfies AdvertisedPriceRequest;

const makeClient = RpcTest.makeClient(ReservationPricingRpcs, {
  flatten: true,
});

const askPrices = async (
  released: readonly PostHogFeatureFlagKey[],
  statedHost: Layer.Layer<WorkspaceHost> = ordinaryHostStatement
) => {
  const database = await makeRecordingWorkspaceDatabase(() => []);
  let releaseReads = 0;
  let sessionReads = 0;
  const host = Layer.mergeAll(
    database.layer,
    makeRecordingAdvisoryLock().layer,
    releasedWhile((key) => {
      releaseReads += 1;
      return released.includes(key);
    }),
    statedHost,
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async () => {
        sessionReads += 1;
        return null;
      },
    }),
    configured({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      CHECKOUT_PAY_STATE_KEYS: sealedKeys,
      DOTYPOS_API_URL: "https://dotypos.test.invalid/v2",
      DOTYPOS_BRANCH_ID: "1",
      DOTYPOS_CLIENT_ID: "synthetic-client",
      DOTYPOS_CLIENT_SECRET: "synthetic-secret",
      DOTYPOS_CLOUD_ID: "2",
      DOTYPOS_EMPLOYEE_ID: "3",
      DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
      GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
      GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
      GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
      GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
    })
  );
  const result = await Effect.runPromise(
    makeClient.pipe(
      Effect.flatMap((client) =>
        client("ReservationPricing.advertisedPrices", {
          requests: [cowork, office],
        })
      ),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ReservationPricingRpcHandlers,
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "en-US",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            cookie: "__Secure-better-auth.session_token=ada",
          })
        ).pipe(Layer.provide(host))
      )
    )
  );
  return {
    result,
    releaseReads,
    sessionReads,
    queries: database.statements.length,
  };
};

const priced = async (released: readonly PostHogFeatureFlagKey[]) => {
  const { result } = await askPrices(released);
  if (result._tag === "Failure") throw result.failure;
  return result.success;
};

describe("ReservationPricing.advertisedPrices", () => {
  test("an ordinary host offers its own prices for what is released", async () => {
    const [coworkOffer, officeOffer] = await priced([]);

    expect(officeOffer).toBeNull();
    expect(coworkOffer?.kind).toBe("cowork");
    const offered = await Effect.runPromise(
      openAdvertisedPriceState(coworkOffer?.advertisedPriceToken ?? "").pipe(
        Effect.provide(SealedStateKeys.fromConfiguration(sealedKeys))
      )
    );
    expect(offered.reservation).toEqual(cowork.reservation);
    expect(offered.locale).toBe("en-US");

    const [, releasedOffice] = await priced(["office_page"]);
    expect(releasedOffice?.kind).toBe("office");
  });

  test.each(refusedHosts)(
    "$name is refused before a session or a price is read",
    async ({ layer }) => {
      const { result, releaseReads, sessionReads, queries } = await askPrices(
        ["office_page"],
        layer
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ReservationPricingUnavailable" },
      });
      expect(sessionReads).toBe(0);
      expect(releaseReads).toBe(0);
      expect(queries).toBe(0);
    }
  );
});
