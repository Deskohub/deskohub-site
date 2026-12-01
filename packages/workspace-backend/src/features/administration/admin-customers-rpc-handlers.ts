import {
  AdminCustomerExportUnavailable,
  AdminCustomersRpcs,
  AdminCustomersUnavailable,
} from "@deskohub/workspace-rpc";
import { DateTime, Effect, Layer, Option } from "effect";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { AdministrationCustomerReads } from "./administration-customer-reads.service";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import {
  describeAdministrationCustomer,
  toAdminDotyposCustomer,
} from "./customer-identity";

/** Storage and Dotypos failures, and defects, read as the customers being unavailable. */
const orUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() => new AdminCustomersUnavailable()),
    Effect.catchDefect(() => Effect.fail(new AdminCustomersUnavailable()))
  );

/** The customer administration handlers over whichever reads the caller provides. */
export const AdminCustomersRpcHandlersOver = AdminCustomersRpcs.toLayer(
  AdminCustomersRpcs.of({
    "AdminCustomers.listCustomers": (input) =>
      Effect.flatMap(AdministrationCustomerReads, (reads) =>
        reads.listCustomers(input)
      ).pipe(orUnavailable),
    "AdminCustomers.searchCustomers": Effect.fn(function* ({ query }) {
      const directory = yield* AdministrationCustomerDirectory;
      const { kind, customers } = yield* directory.search(query);
      const now = yield* DateTime.nowAsDate;
      return {
        kind,
        customers: customers.map((customer) =>
          describeAdministrationCustomer(customer, now)
        ),
      };
    }, orUnavailable),
    "AdminCustomers.getCustomer": Effect.fn(function* ({ customerId }) {
      const directory = yield* AdministrationCustomerDirectory;
      const found = yield* directory.find(customerId);
      const now = yield* DateTime.nowAsDate;
      return Option.match(found, {
        onNone: () => ({ kind: "absent" as const }),
        onSome: (customer) => ({
          kind: "found" as const,
          customer: toAdminDotyposCustomer(customer, now),
        }),
      });
    }, orUnavailable),
    "AdminCustomers.getCustomerActivity": ({ customerId }) =>
      Effect.flatMap(AdministrationCustomerReads, (reads) =>
        reads.loadCustomerActivity(customerId)
      ).pipe(orUnavailable),
    "AdminCustomers.getCustomerReservationActivity": ({ customerId }) =>
      Effect.flatMap(AdministrationCustomerReads, (reads) =>
        reads.loadCustomerReservationActivity(customerId)
      ).pipe(orUnavailable),
    "AdminCustomers.listCustomerReservations": ({ customerId, page }) =>
      Effect.flatMap(AdministrationCustomerReads, (reads) =>
        reads.loadCustomerReservations({
          customerId,
          ...(page !== undefined && { page }),
        })
      ).pipe(orUnavailable),
    "AdminCustomers.exportCustomers": (input) =>
      Effect.flatMap(AdministrationCustomerReads, (reads) =>
        reads.exportCustomers(input)
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "AdministrationListSourceUnavailableError"
            ? new AdminCustomerExportUnavailable()
            : new AdminCustomersUnavailable()
        ),
        Effect.catchDefect(() => Effect.fail(new AdminCustomersUnavailable()))
      ),
  })
);

/**
 * The customer administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminCustomersRpcHandlers = Layer.mergeAll(
  AdminCustomersRpcHandlersOver.pipe(
    Layer.provide(
      AdministrationCustomerReads.Default.pipe(Layer.provide(ContainerDotypos))
    )
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
