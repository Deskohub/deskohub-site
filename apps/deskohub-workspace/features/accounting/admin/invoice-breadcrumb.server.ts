import "server-only";

import { Effect, Layer } from "effect";
import { cache } from "react";
import { m } from "@/features/administration/i18n";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import { decodeInvoiceAdministrationId } from "./invoice-administration-identifier";
import { InvoiceBreadcrumbService } from "./invoice-breadcrumb.service";

const getAdministrationInvoiceBreadcrumbFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationInvoiceBreadcrumb">,
  invoiceId: string
) =>
  Effect.flatMap(
    Effect.option(decodeInvoiceAdministrationId(invoiceId)),
    (id) =>
      id._tag === "None"
        ? Effect.succeed(null)
        : client
            .getAdministrationInvoiceBreadcrumb({ invoiceId: id.value })
            .pipe(Effect.map(({ invoiceNumber }) => invoiceNumber))
  );

export const loadInvoiceAdministrationBreadcrumbLabel = cache(
  async (invoiceId: string, locale: Locale) => {
    const invoiceNumber = await runAdministrationPage(
      "invoice-administration.breadcrumb",
      withAdministrationTransport(
        locale,
        Effect.gen(function* () {
          const id = yield* decodeInvoiceAdministrationId(invoiceId);
          const breadcrumb = yield* InvoiceBreadcrumbService;
          return yield* breadcrumb.getInvoiceNumber(id);
        }).pipe(
          Effect.catchTag("InvoiceAdministrationNotFoundError", () =>
            Effect.succeed(null)
          ),
          Effect.provide(InvoiceBreadcrumbService.Live)
        ),
        (client) =>
          getAdministrationInvoiceBreadcrumbFromBackend(client, invoiceId)
      ),
      Layer.empty,
      {
        locale,
        query: (client) =>
          getAdministrationInvoiceBreadcrumbFromBackend(client, invoiceId),
      }
    );
    if (!invoiceNumber) return undefined;
    return m.accountingInvoiceBreadcrumb({ invoiceNumber }, { locale });
  }
);
