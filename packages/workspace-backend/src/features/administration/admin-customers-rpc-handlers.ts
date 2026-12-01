import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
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
const unavailableUnlessAnswered = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() => new AdminCustomersUnavailable()),
    Effect.catchDefect(() => Effect.fail(new AdminCustomersUnavailable()))
  );

/**
 * The customer administration handlers over whichever reads the caller
 * provides. Each call builds its own reads, so a process without Dotypos
 * configuration still starts and answers these calls as unavailable.
 */
export const adminCustomersRpcHandlersOver = <E, R>(
  sources: Layer.Layer<
    AdministrationCustomerReads | AdministrationCustomerDirectory,
    E,
    R
  >
) => {
  const orUnavailable = <A, E2, R2>(
    effect: Effect.Effect<
      A,
      E2,
      R2 | AdministrationCustomerReads | AdministrationCustomerDirectory
    >
  ) => unavailableUnlessAnswered(Effect.provide(effect, sources));
  return AdminCustomersRpcs.toLayer(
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
          Effect.provide(sources),
          Effect.mapError((error) =>
            error instanceof AdministrationListSourceUnavailableError
              ? new AdminCustomerExportUnavailable()
              : new AdminCustomersUnavailable()
          ),
          Effect.catchDefect(() => Effect.fail(new AdminCustomersUnavailable()))
        ),
    })
  );
};

/**
 * The customer administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminCustomersRpcHandlers = Layer.mergeAll(
  adminCustomersRpcHandlersOver(
    AdministrationCustomerReads.Default.pipe(Layer.provide(ContainerDotypos))
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
