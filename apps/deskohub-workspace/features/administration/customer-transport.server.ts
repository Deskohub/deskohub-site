import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { DateTime, Effect, Option } from "effect";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import {
  type AdministrationCustomerExportInput,
  type AdministrationCustomerListInput,
  AdministrationService,
} from "./administration.service";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import {
  type AdminDotyposCustomer,
  describeAdministrationCustomer,
  toAdminDotyposCustomer,
} from "./customer-identity";

/** Remote read for one page of the customer list. */
export const listAdministrationCustomersRemote =
  (input: AdministrationCustomerListInput) => (client: WorkspaceRpcClient) =>
    client.listAdministrationCustomers(input);

/** One page of the customer list. */
export const listAdministrationCustomers = (
  locale: SupportedLocale,
  input: AdministrationCustomerListInput
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.listCustomers(input)
    ).pipe(Effect.provide(AdministrationService.Live)),
    listAdministrationCustomersRemote(input)
  );

/** Every customer the list's filters match, for the CSV export. */
export const exportAdministrationCustomers = (
  locale: SupportedLocale,
  input: AdministrationCustomerExportInput
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.exportCustomers(input)
    ).pipe(Effect.provide(AdministrationService.Live)),
    (client) => client.exportAdministrationCustomers(input)
  );

/** Remote read for the findable customers matching an administrator's search. */
export const searchAdministrationCustomersRemote =
  (query: string) => (client: WorkspaceRpcClient) =>
    client.searchAdministrationCustomers({ query });

/** The findable customers matching an administrator's search. */
export const searchAdministrationCustomers = (
  locale: SupportedLocale,
  query: string
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const directory = yield* AdministrationCustomerDirectory;
      const { kind, customers } = yield* directory.search(query);
      const now = yield* DateTime.nowAsDate;
      return {
        kind,
        customers: customers.map((customer) =>
          describeAdministrationCustomer(customer, now)
        ),
      };
    }).pipe(Effect.provide(AdministrationCustomerDirectory.Live)),
    searchAdministrationCustomersRemote(query)
  );

/** Remote read for a findable customer as its profile shows it; none when absent. */
export const findAdministrationCustomerRemote =
  (customerId: DotyposCustomerId) => (client: WorkspaceRpcClient) =>
    client
      .getAdministrationCustomer({ customerId })
      .pipe(
        Effect.map(
          (lookup): Option.Option<AdminDotyposCustomer> =>
            lookup.kind === "found"
              ? Option.some(lookup.customer)
              : Option.none()
        )
      );

/** A findable customer as its profile shows it, named when it was read; none when absent. */
export const findAdministrationCustomer = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const directory = yield* AdministrationCustomerDirectory;
      const found = yield* directory.find(customerId);
      const now = yield* DateTime.nowAsDate;
      return Option.map(found, (customer) =>
        toAdminDotyposCustomer(customer, now)
      );
    }).pipe(Effect.provide(AdministrationCustomerDirectory.Live)),
    findAdministrationCustomerRemote(customerId)
  );

/** Remote read for a customer's recent reservations, payments, stats and marketing consent. */
export const readAdministrationCustomerActivityRemote =
  (customerId: DotyposCustomerId) => (client: WorkspaceRpcClient) =>
    client.getAdministrationCustomerActivity({ customerId });

/** A customer's recent reservations, payments, stats and marketing consent. */
export const readAdministrationCustomerActivity = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.loadCustomerActivity(customerId)
    ).pipe(Effect.provide(AdministrationService.Live)),
    readAdministrationCustomerActivityRemote(customerId)
  );

/** Remote read for a customer's reservations per day over the last year. */
export const readAdministrationCustomerReservationActivityRemote =
  (customerId: DotyposCustomerId) => (client: WorkspaceRpcClient) =>
    client.getAdministrationCustomerReservationActivity({ customerId });

/** A customer's reservations per day over the last year. */
export const readAdministrationCustomerReservationActivity = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.loadCustomerReservationActivity(customerId)
    ).pipe(Effect.provide(AdministrationService.Live)),
    readAdministrationCustomerReservationActivityRemote(customerId)
  );
