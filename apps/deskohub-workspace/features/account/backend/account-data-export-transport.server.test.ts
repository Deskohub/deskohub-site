import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import {
  AccountDataExportLoadFailed,
  AccountDataExportUnavailable,
  CallerAuthenticationUnavailable,
  CallerDeletionPending,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";
import { strFromU8, unzipSync } from "fflate";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import { accountDataExportSections } from "../account-data-export-sections";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");

const sections = {
  "identity.json": { accountId: "synthetic-account" },
  "passkeys.json": [],
  "connected-assistants.json": [],
  "dotypos-profile.json": null,
  "reservation-history.json": [],
  "workspace-reservations.json": [],
  "payments.json": { payments: [], latePaymentRecoveries: [] },
  "discount-applications.json": [],
  "invoices.json": { invoices: [], customerEmailDeliveries: [] },
  "consents.json": { marketingConsent: null, legalEvidenceEvents: [] },
  "access-grants.json": { accessGrants: [] },
  "withdrawals.json": [],
};
const invoicePdf = {
  path: "invoices/WS-FV-2099-000001.pdf",
  content: new TextEncoder().encode("%PDF-synthetic"),
};

let answer: Effect.Effect<unknown, { readonly _tag: string }> = Effect.fail(
  new AccountDataExportUnavailable()
);
const remote = mock(() => answer);
// The legal page reads the request's own headers.
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => new Headers(),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { AccountDataExportServiceWithTransport } = await import(
  "./account-data-export-transport.server"
);
const { AccountDataExportService } = await import(
  "./account-data-export.service"
);
const { getAccountDataExportAvailability } = await import(
  "../account-data-export-availability.server"
);

const rpcAccountTransport = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    VERCEL_ENV: "production",
    WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
  })
);

const download = Effect.flatMap(
  AccountDataExportService,
  (service) => service.download
).pipe(
  Effect.provide(AccountDataExportServiceWithTransport),
  Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
  Effect.provide(rpcAccountTransport)
);

test("packs the backend's export into the archive", async () => {
  answer = Effect.succeed({
    generatedAt: "2099-03-04T05:06:07Z",
    sections,
    documents: [invoicePdf],
  });
  remote.mockClear();
  const { bytes, fileName } = await Effect.runPromise(download);
  expect(remote).toHaveBeenCalledTimes(1);
  expect(fileName).toBe("deskohub-account-data-2099-03-04.zip");
  const entries = unzipSync(bytes);
  expect(Object.keys(entries)).toEqual([
    "manifest.json",
    ...accountDataExportSections.map(({ path }) => path),
    invoicePdf.path,
  ]);
  expect(
    JSON.parse(strFromU8(entries["identity.json"] ?? new Uint8Array()))
  ).toEqual(sections["identity.json"]);
  expect(entries[invoicePdf.path]).toEqual(invoicePdf.content);
  expect(
    JSON.parse(strFromU8(entries["manifest.json"] ?? new Uint8Array()))
  ).toMatchObject({
    generatedAt: "2099-03-04T05:06:07Z",
    documents: [{ path: invoicePdf.path, description: expect.any(String) }],
  });
});

const { "passkeys.json": _, ...sectionsBeforePasskeys } = sections;

test.each([
  ["without the PDF documents", { sections }],
  [
    "without a newer section",
    { sections: sectionsBeforePasskeys, documents: [] },
  ],
])(
  "refuses an export from an earlier backend %s instead of packing it",
  async (_name, parts) => {
    answer = Effect.succeed({ generatedAt: "2099-03-04T05:06:07Z", ...parts });
    const error = await Effect.runPromise(Effect.flip(download));
    expect(error).toMatchObject({
      _tag: "AccountDataExportLoadError",
      code: "archive",
      kind: "unreadable",
    });
  }
);

test.each([
  "elsewhere/WS-FV-2099-000001.pdf",
  "invoices/nested/WS-FV-2099-000001.pdf",
  "invoices/.pdf",
  "invoices/WS-FV-2099-000001.txt",
])("refuses a document entry at %s", async (path) => {
  answer = Effect.succeed({
    generatedAt: "2099-03-04T05:06:07Z",
    sections,
    documents: [{ ...invoicePdf, path }],
  });
  const error = await Effect.runPromise(Effect.flip(download));
  expect(error).toMatchObject({
    _tag: "AccountDataExportLoadError",
    code: "archive",
  });
});

test.each([
  ["an unavailable export", new AccountDataExportUnavailable()],
  ["a signed-out caller", new CallerUnauthenticated()],
  ["a caller awaiting deletion", new CallerDeletionPending()],
])("reads %s as unavailable", async (_name, failure) => {
  answer = Effect.fail(failure);
  const error = await Effect.runPromise(Effect.flip(download));
  expect(error._tag).toBe("AccountDataExportUnavailableError");
});

test("keeps the backend's load failure", async () => {
  answer = Effect.fail(
    new AccountDataExportLoadFailed({ code: "payments", kind: "over-limit" })
  );
  const error = await Effect.runPromise(Effect.flip(download));
  expect(error).toMatchObject({
    _tag: "AccountDataExportLoadError",
    code: "payments",
    kind: "over-limit",
  });
});

test("reads an unavailable caller authority as a load failure", async () => {
  answer = Effect.fail(new CallerAuthenticationUnavailable());
  const error = await Effect.runPromise(Effect.flip(download));
  expect(error).toMatchObject({
    _tag: "AccountDataExportLoadError",
    code: "account.authority",
  });
});

test("refuses an unreadable export instant", async () => {
  answer = Effect.succeed({
    generatedAt: "not-an-instant",
    sections,
    documents: [],
  });
  const error = await Effect.runPromise(Effect.flip(download));
  expect(error).toMatchObject({
    _tag: "AccountDataExportLoadError",
    code: "archive",
  });
});

describe("legal page availability over RPC", () => {
  // The page's runtime reads its config from the environment.
  const settings = {
    VERCEL_ENV: "production",
    WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
  };
  const previous = Object.fromEntries(
    Object.keys(settings).map((name) => [name, process.env[name]])
  );
  beforeAll(() => {
    Object.assign(process.env, settings);
  });
  afterAll(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  test("offers the export when the backend authorizes it", async () => {
    answer = Effect.void;
    remote.mockClear();
    expect(await getAccountDataExportAvailability("en-US")).toBe(true);
    expect(remote).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["an unavailable export", new AccountDataExportUnavailable()],
    ["a signed-out caller", new CallerUnauthenticated()],
    ["an unreadable caller authority", new CallerAuthenticationUnavailable()],
    [
      "a load failure",
      new AccountDataExportLoadFailed({
        code: "account.authority",
        kind: "unreadable",
      }),
    ],
  ])("offers no export for %s", async (_name, failure) => {
    answer = Effect.fail(failure);
    remote.mockClear();
    expect(await getAccountDataExportAvailability("en-US")).toBe(false);
    expect(remote).toHaveBeenCalledTimes(1);
  });

  test("offers no export when the backend call dies", async () => {
    answer = Effect.die("synthetic transport defect");
    remote.mockClear();
    expect(await getAccountDataExportAvailability("en-US")).toBe(false);
    expect(remote).toHaveBeenCalledTimes(1);
  });
});
