import type { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminCustomerExportRequest,
  AdminCustomerSummary,
  AdminReservationExportRequest,
  AdminReservationSummary,
  CallerContext,
  RequireAdministrator,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import type {
  AdministrationCustomerSummary,
  AdministrationReservationSummary,
} from "./administration.service";
import { serveAdministrationApi } from "./installed-administration.test-utils";

const partialFields = {
  dateFilterUnavailable: Schema.Boolean,
  dateSortUnavailable: Schema.Boolean,
};
const incompleteId = { customerId: Schema.optionalKey(Schema.String) };

// Two ways an API could answer an export with less than the whole list: the
// list's own page, which can say a filter was left out, and rows missing what
// the contract requires.
const partialPageExports = RpcGroup.make(
  Rpc.make("AdminCustomers.exportCustomers", {
    payload: AdminCustomerExportRequest,
    success: Schema.Struct({
      ...partialFields,
      items: Schema.Array(AdminCustomerSummary),
    }),
  }),
  Rpc.make("AdminReservations.exportReservations", {
    payload: AdminReservationExportRequest,
    success: Schema.Struct({
      ...partialFields,
      items: Schema.Array(AdminReservationSummary),
    }),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext);
const incompleteRowExports = RpcGroup.make(
  Rpc.make("AdminCustomers.exportCustomers", {
    payload: AdminCustomerExportRequest,
    success: Schema.Array(
      Schema.Struct({ ...AdminCustomerSummary.fields, ...incompleteId })
    ),
  }),
  Rpc.make("AdminReservations.exportReservations", {
    payload: AdminReservationExportRequest,
    success: Schema.Array(
      Schema.Struct({ ...AdminReservationSummary.fields, ...incompleteId })
    ),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext);

/** A paired API that admits the administrator, then answers only in part. */
export const servePartialExportsApi = (
  expected: PreviewProofTarget,
  shape: "partial-page" | "incomplete-row",
  {
    customer,
    reservation,
  }: {
    readonly customer: AdministrationCustomerSummary;
    readonly reservation: AdministrationReservationSummary;
  },
  disposables: (() => Promise<void>)[],
  access: ReturnType<typeof recordAdministratorAccess>
) => {
  let replies = 0;
  const reply = <A>(value: A) =>
    Effect.sync(() => {
      replies += 1;
      return value;
    });
  const { customerId: _customerId, ...incompleteCustomer } = customer;
  const { customerId: _reservationCustomerId, ...incompleteReservation } =
    reservation;
  const marks = { dateFilterUnavailable: true, dateSortUnavailable: true };
  const services = Layer.mergeAll(
    access.layer,
    WorkspaceRpcSerialization,
    Logger.layer([])
  );
  const options = { protocol: "http", disableFatalDefects: true } as const;
  return {
    replies: () => replies,
    answer: serveAdministrationApi(expected, disposables, (path) =>
      shape === "partial-page"
        ? RpcServer.layerHttp({
            ...options,
            group: partialPageExports,
            path,
          }).pipe(
            Layer.provide(
              Layer.merge(
                services,
                partialPageExports.toLayer({
                  "AdminCustomers.exportCustomers": () =>
                    reply({ ...marks, items: [customer] }),
                  "AdminReservations.exportReservations": () =>
                    reply({ ...marks, items: [reservation] }),
                })
              )
            )
          )
        : RpcServer.layerHttp({
            ...options,
            group: incompleteRowExports,
            path,
          }).pipe(
            Layer.provide(
              Layer.merge(
                services,
                incompleteRowExports.toLayer({
                  "AdminCustomers.exportCustomers": () =>
                    reply([customer, incompleteCustomer]),
                  "AdminReservations.exportReservations": () =>
                    reply([reservation, incompleteReservation]),
                })
              )
            )
          )
    ),
  };
};
