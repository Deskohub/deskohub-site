import { describe, expect, test } from "bun:test";
import type { Layer } from "effect";
import type { AdministrationReservationReads } from "../../administration/administration-reservation-reads.service";
import type { InvoiceAdministrationLive } from "./invoice-administration.live";

type RequirementsOf<L> =
  L extends Layer.Layer<infer _Provided, infer _Error, infer Requirements>
    ? Requirements
    : never;

type IsNever<T> = [T] extends [never] ? true : false;

const liveModules = [
  new URL("./invoice-administration.live.ts", import.meta.url).pathname,
  new URL(
    "../../administration/administration-reservation-reads.service.ts",
    import.meta.url
  ).pathname,
];

describe("live invoice administration layers", () => {
  test("need nothing from their callers", () => {
    const invoiceAdministration: IsNever<
      RequirementsOf<typeof InvoiceAdministrationLive>
    > = true;
    const reservationReads: IsNever<
      RequirementsOf<typeof AdministrationReservationReads.Live>
    > = true;

    expect([invoiceAdministration, reservationReads]).toEqual([true, true]);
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
