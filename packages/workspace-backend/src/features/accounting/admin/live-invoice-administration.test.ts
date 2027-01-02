import { describe, expect, test } from "bun:test";
import type { Layer } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import type { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import type { AdministrationReservationReads } from "../../administration/administration-reservation-reads.service";
import type { HostFeatureFlagSources } from "../../feature-flags/backend/host-feature-flag-sources";
import type { HostedInvoiceSources } from "./admin-invoices-rpc-handlers";
import type { InvoiceAdministrationService } from "./invoice-administration.service";

type RequirementsOf<L> =
  L extends Layer.Layer<infer _Provided, infer _Error, infer Requirements>
    ? Requirements
    : never;

type IsNever<T> = [T] extends [never] ? true : false;

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const liveModules = [
  new URL("./invoice-administration.service.ts", import.meta.url).pathname,
  new URL("./admin-invoices-rpc-handlers.ts", import.meta.url).pathname,
  new URL(
    "../../administration/administration-reservation-reads.service.ts",
    import.meta.url
  ).pathname,
];

describe("live invoice administration layers", () => {
  test("need nothing from their callers but a queue publisher", () => {
    const invoiceAdministration: Equals<
      RequirementsOf<typeof InvoiceAdministrationService.Live>,
      QueuePublisher
    > = true;
    const reservationReads: IsNever<
      RequirementsOf<typeof AdministrationReservationReads.Live>
    > = true;

    expect([invoiceAdministration, reservationReads]).toEqual([true, true]);
  });

  test("the hosted sources take the host's database, queue and flag sources instead of their own", () => {
    const hostedSources: Equals<
      RequirementsOf<typeof HostedInvoiceSources>,
      | WorkspaceDatabase
      | WorkspaceDatabaseAdvisoryLock
      | QueuePublisher
      | HostFeatureFlagSources
    > = true;

    expect(hostedSources).toBe(true);
  });

  test("builds hosted invoice administration without host flag registration", async () => {
    const script = `
      import { Effect, Layer } from "effect";
      import { HostedInvoiceSources } from ${JSON.stringify(liveModules[1])};
      import { WorkspaceDatabase } from ${JSON.stringify(new URL("../../../db/database.service.ts", import.meta.url).pathname)};
      import { WorkspaceDatabaseAdvisoryLock } from ${JSON.stringify(new URL("../../../db/postgres-advisory-lock.ts", import.meta.url).pathname)};
      import { StandaloneBackendHost } from ${JSON.stringify(new URL("../../../standalone-backend-host.ts", import.meta.url).pathname)};
      await Effect.runPromise(Effect.scoped(Layer.build(HostedInvoiceSources.pipe(
        Layer.provide(Layer.mergeAll(
          Layer.mock(WorkspaceDatabase, {}),
          Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
          StandaloneBackendHost
        ))
      ))));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: {
        PATH: process.env.PATH ?? "",
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32).toString("base64url")}`,
        DOTYPOS_API_URL: "https://dotypos.invalid",
        DOTYPOS_BRANCH_ID: "1",
        DOTYPOS_CLIENT_ID: "synthetic-client",
        DOTYPOS_CLIENT_SECRET: "synthetic-secret",
        DOTYPOS_CLOUD_ID: "1",
        DOTYPOS_EMPLOYEE_ID: "1",
        DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
      },
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  }, 30_000);

  test("import without any provider environment", async () => {
    const script = liveModules
      .map((path) => `await import(${JSON.stringify(path)});`)
      .join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { PATH: process.env.PATH ?? "" },
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  }, 30_000);
});
