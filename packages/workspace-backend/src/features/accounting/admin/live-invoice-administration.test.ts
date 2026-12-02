import { describe, expect, test } from "bun:test";
import type { Layer } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import type { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import type { AdministrationReservationReads } from "../../administration/administration-reservation-reads.service";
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

  test("the hosted sources take the host's database instead of opening a pool", () => {
    const hostedSources: Equals<
      RequirementsOf<typeof HostedInvoiceSources>,
      WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock
    > = true;

    expect(hostedSources).toBe(true);
  });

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
