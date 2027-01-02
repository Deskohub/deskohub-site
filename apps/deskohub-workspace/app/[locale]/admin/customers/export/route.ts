import { getAdministrationCustomerExportColumns } from "@/features/administration/customer-export";
import { customerListQuery } from "@/features/administration/customer-list-query";
import { exportAdministrationCustomers } from "@/features/administration/customer-transport.server";
import { defineAdministrationListExportRoute } from "@/features/administration/list-export.server";

// The export reads Dotypos in sequence: the date range, then batches of
// customers and single reads of any a batch left out. Each read can wait out
// the 30-second Dotypos request timeout and retry, which the default duration
// can't fit.
export const maxDuration = 300;

const exportCustomers = defineAdministrationListExportRoute({
  columns: getAdministrationCustomerExportColumns,
  installed: (client, params) =>
    client.exportAdministrationCustomers(customerListQuery.parseExport(params)),
  name: "customers",
  rows: (params, locale) =>
    exportAdministrationCustomers(
      locale,
      customerListQuery.parseExport(params)
    ),
});

export { exportCustomers as GET };
