import { describe, expect, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  type DotyposTable as Table,
} from "@deskohub/dotypos";
import {
  getOfficeReservationSeatCapacity,
  readOfficeReservationSeatCapacity,
} from "@deskohub/workspace-backend/features/office/backend/office-reservation-capacity";
import { Effect, Layer } from "effect";

const getSeatCapacity = (tables: readonly Table[]) =>
  Effect.runSync(getOfficeReservationSeatCapacity(tables));

const makeTable = ({
  id,
  ...input
}: Partial<Omit<Table, "id">> & { readonly id: string }): Table => ({
  _cloudId: DotyposCloudIdSchema.make("cloud"),
  display: true,
  enabled: true,
  name: id,
  seats: "1",
  tags: ["reservation:office"],
  ...input,
  id: DotyposTableIdSchema.make(id),
});

describe("getOfficeReservationSeatCapacity", () => {
  test("rejects multiple assignable office tables", () => {
    expect(
      Effect.runSync(
        Effect.flip(
          getOfficeReservationSeatCapacity([
            makeTable({ id: "office-small", seats: "4" }),
            makeTable({ id: "office-large", seats: "8" }),
            makeTable({ id: "cowork", seats: "20", tags: ["tier:basic"] }),
          ])
        )
      )
    ).toMatchObject({ _tag: "OfficeTableUnconfigured" });
  });

  test("ignores unavailable office tables when one assignable table remains", () => {
    expect(
      getSeatCapacity([
        makeTable({ id: "disabled", enabled: false, seats: "12" }),
        makeTable({ id: "hidden", display: false, seats: "10" }),
        makeTable({ id: "office", seats: "3" }),
      ])
    ).toBe(3);
  });
});

describe("readOfficeReservationSeatCapacity", () => {
  test("reads the office table's seats from Dotypos", () => {
    const dotypos = Layer.mock(DotyposService, {
      getTables: () =>
        Effect.succeed([
          makeTable({ id: "office", seats: "6" }),
          makeTable({ id: "cowork", seats: "20", tags: ["tier:basic"] }),
        ]),
    });

    expect(
      Effect.runSync(
        readOfficeReservationSeatCapacity().pipe(Effect.provide(dotypos))
      )
    ).toBe(6);
  });
});
