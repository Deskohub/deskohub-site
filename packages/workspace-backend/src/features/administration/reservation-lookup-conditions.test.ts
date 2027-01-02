import { expect, test } from "bun:test";
import { censorDatabaseQueryParams } from "@deskohub/workspace-telemetry/censorship";
import { and, sql as rawSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { getReservationLookupConditions } from "./reservation-lookup-conditions";

test("keeps a typed name or email out of query logs", () => {
  const typed = "synthetic.customer1990";
  const { params, sql } = new PgDialect().sqlToQuery(
    and(...Object.values(getReservationLookupConditions(typed))) ??
      rawSql`false`
  );

  expect(params).toContain(typed);
  expect(censorDatabaseQueryParams(sql, params)).not.toContain(typed);
});
