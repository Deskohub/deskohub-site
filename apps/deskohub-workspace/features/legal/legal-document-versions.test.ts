import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  legalDocumentKeys,
  publishedLegalDocumentVersions,
  unlimitedAutoRenewalDocumentKeys,
  unlimitedAutoRenewalPreviewDocumentVersions,
} from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import { locales } from "@/features/i18n";
import { hashLegalDocument } from "./canonical-document";
import { getLegalDocument } from "./content";
import { unlimitedAutoRenewalLegalDocuments as czech } from "./locales/cs-CZ/documents";
import { unlimitedAutoRenewalLegalDocuments as english } from "./locales/en-US/documents";

const previewDocuments = { "cs-CZ": czech, "en-US": english };

describe("recorded legal document versions", () => {
  test("record the hash of every published document", () => {
    // On failure, copy the received versions into the table.
    expect(publishedLegalDocumentVersions).toEqual(
      Object.fromEntries(
        locales.map((locale) => [
          locale,
          Object.fromEntries(
            legalDocumentKeys.map((documentKey) => [
              documentKey,
              hashLegalDocument(getLegalDocument(locale, documentKey)),
            ])
          ),
        ])
      )
    );
  });

  test("record the hash of every document the renewal preview serves", () => {
    // On failure, copy the received versions into the table.
    expect(unlimitedAutoRenewalPreviewDocumentVersions).toEqual({
      "cs-CZ": previewVersionsOf("cs-CZ"),
      "en-US": previewVersionsOf("en-US"),
    });
  });
});

function previewVersionsOf(locale: keyof typeof previewDocuments) {
  return Object.fromEntries(
    unlimitedAutoRenewalDocumentKeys.map((documentKey) => [
      documentKey,
      hashLegalDocument({
        ...getLegalDocument(locale, documentKey),
        ...previewDocuments[locale][documentKey],
      }),
    ])
  );
}

const appRoot = resolve(import.meta.dir, "../..");
const transpiler = new Bun.Transpiler({ loader: "tsx" });

const resolveAppModule = (from: string, specifier: string) => {
  if (!(specifier.startsWith("@/") || specifier.startsWith("."))) {
    return undefined;
  }
  const base = specifier.startsWith("@/")
    ? join(appRoot, specifier.slice(2))
    : resolve(dirname(from), specifier);
  return ["", ".ts", ".tsx", "/index.ts"]
    .map((extension) => `${base}${extension}`)
    .find((path) => existsSync(path) && !path.endsWith("/"));
};

/** Every module and package specifier a module statically loads at runtime. */
const runtimeImportsOf = (entry: string) => {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const visit = (path: string) => {
    if (modules.has(path)) {
      return;
    }
    modules.add(path);
    for (const { path: specifier, kind } of transpiler.scanImports(
      readFileSync(path, "utf8")
    )) {
      if (kind !== "import-statement") {
        continue;
      }
      const next = resolveAppModule(path, specifier);
      if (next === undefined) {
        packages.add(specifier);
      } else {
        visit(next);
      }
    }
  };
  visit(entry);
  return { modules: [...modules], packages: [...packages] };
};

describe("backend legal modules", () => {
  test.each([
    "document-version.ts",
    "consent-banner-revision.ts",
    "published-payment-documents.server.ts",
  ])("%s never loads the documents or their rendering", (entry) => {
    const { modules, packages } = runtimeImportsOf(
      join(import.meta.dir, entry)
    );

    expect(modules.filter((path) => /\.tsx$/.test(path))).toEqual([]);
    expect(
      modules.filter((path) =>
        /features\/legal\/(content|canonical-document|index)\.ts/.test(path)
      )
    ).toEqual([]);
    expect(
      packages.filter((specifier) =>
        /^(react|react-dom|@react-pdf\/|next)(\/|$)/.test(specifier)
      )
    ).toEqual([]);
  });
});
