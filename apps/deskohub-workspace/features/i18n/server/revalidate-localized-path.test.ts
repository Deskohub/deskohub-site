import { expect, mock, test } from "bun:test";

import { getUnprefixedPagePath } from "../routing";

const revalidatedPaths: string[] = [];

const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

test("revalidates the page in every locale", async () => {
  const { revalidateLocalizedPath } = await import(
    "./revalidate-localized-path"
  );

  revalidateLocalizedPath(
    getUnprefixedPagePath("/[locale]/admin/invoices/[invoiceId]", {
      invoiceId: "invoice-id",
    })
  );

  expect(revalidatedPaths.sort()).toEqual([
    "/cs-CZ/admin/invoices/invoice-id",
    "/de-DE/admin/invoices/invoice-id",
    "/en-US/admin/invoices/invoice-id",
    "/hi-IN/admin/invoices/invoice-id",
    "/sk-SK/admin/invoices/invoice-id",
    "/uk-UA/admin/invoices/invoice-id",
    "/vi-VN/admin/invoices/invoice-id",
  ]);
});
