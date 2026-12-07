import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { DateTime, Effect, Option } from "effect";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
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
    (client) => client.listAdministrationCustomers(input)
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
    (client) => client.searchAdministrationCustomers({ query })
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
    (client) =>
      client
        .getAdministrationCustomer({ customerId })
        .pipe(
          Effect.map(
            (lookup): Option.Option<AdminDotyposCustomer> =>
              lookup.kind === "found"
                ? Option.some(lookup.customer)
                : Option.none()
          )
        )
  );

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
    (client) => client.getAdministrationCustomerActivity({ customerId })
  );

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
    (client) =>
      client.getAdministrationCustomerReservationActivity({ customerId })
  );

/** One page of a customer's reservations. */
export const listAdministrationCustomerReservations = (
  locale: SupportedLocale,
  input: { readonly customerId: DotyposCustomerId; readonly page: number }
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.loadCustomerReservations(input)
    ).pipe(Effect.provide(AdministrationService.Live)),
    (client) => client.listAdministrationCustomerReservations(input)
  );
