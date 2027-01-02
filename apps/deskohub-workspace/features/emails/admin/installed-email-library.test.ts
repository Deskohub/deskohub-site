import { storedDiscountIdSchema } from "@/features/discounts/persistence-contracts";
import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { EmailDraft, EmailId } from "@deskohub/workspace-admin-api";
import { adminEmailsRpcHandlersWith } from "@deskohub/workspace-backend/features/email-campaigns/admin-emails-rpc-handlers";
import { CampaignImageService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-image.service";
import {
  previewEmailDraft as backendPreviewEmailDraft,
  EmailLibrary,
} from "@deskohub/workspace-backend/features/emails/backend/email-library";
import {
  EmailNotFound,
  EmailPublicationInvalid,
} from "@deskohub/workspace-backend/features/emails/backend/email-persistence.service";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import {
  type AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { nameChangedRecord } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { EmailImageNotAllowed } from "@deskohub/workspace-email-body/features/emails/body/email-image-policy";
import {
  AdminEmailsRpcs,
  AdminEmailsUnavailable,
  Caller,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Cause,
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { emailDiscountSampleCode } from "@/features/emails/values/discount/email-discount-value";
import type { Locale } from "@/features/i18n";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { conflictingAmbientConfig } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { bindingFor } from "@/shared/rpc/preview-frontend-startup.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import {
  cloudImageUrl,
  installedEmailLibraryPreviews,
  makePreviewableDraft,
  serveEmailLibraryRpcApi,
  syntheticAdminUser,
  syntheticArchivedEmailId,
  syntheticCreatedEmailId,
  syntheticForeignImage,
  syntheticLocalCloudName,
  syntheticMinimalDraft,
  syntheticMissingEmailId,
  syntheticNoisyCookies,
  syntheticOtherAdminUser,
  syntheticOtherSessionCookie,
  syntheticOwnCloudName,
  syntheticOwnEmailId,
  syntheticSessionCookie,
  syntheticSiblingCloudName,
  syntheticSiblingEmailId,
} from "./installed-email-library.test-utils";

const access = mockAdministratorAccess("installed-email-library");

let currentLocale: Locale = "cs-CZ";
let connectionCalls = 0;
const updatedTags: string[] = [];
const revalidatedPaths: string[] = [];
const localLibraryCalls: Array<{
  readonly method: string;
  readonly args: unknown[];
}> = [];
let localImageAuthorizeCalls = 0;
let localEmailLayerBuilds = 0;
const localActionLog = inMemoryAdministrationActionLog();

const requestHeaders = administrationHeaders(
  "/cs-CZ/admin/email-campaigns/library"
);

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => {
    connectionCalls += 1;
  },
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(currentLocale),
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  updateTag: (tag: string) => {
    updatedTags.push(tag);
  },
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const emailConfigModule = await import("@/shared/backend/config/email.config");
mock.module("@/shared/backend/config/email.config", () => ({
  ...emailConfigModule,
  WorkspaceEmailLayer: Layer.effectDiscard(
    Effect.sync(() => {
      localEmailLayerBuilds += 1;
    })
  ),
}));

const imagesModule = await import(
  "@/features/email-campaigns/backend/campaign-image.service"
);
mock.module(
  "@/features/email-campaigns/backend/campaign-image.service",
  () => ({
    ...imagesModule,
    CampaignImageServiceLive: Layer.succeed(imagesModule.CampaignImageService, {
      authorizeUpload: Effect.sync(() => {
        localImageAuthorizeCalls += 1;
        return {
          url: "https://api.cloudinary.invalid/v1_1/local/image/upload",
          fields: { signature: "local-signature" },
          publicId: "email-campaigns/preview/local",
        };
      }),
    }),
  })
);

const { AdministrationActionLog } = await import(
  "@/features/admin-cli/administration-action-log.service"
);
const originalActionLogLive = AdministrationActionLog.Live;
AdministrationActionLog.Live = localActionLog.layer;

const localDecodedDraft = Schema.decodeUnknownSync(EmailDraft)(
  syntheticMinimalDraft
);
const originalEmailLibraryDefault = EmailLibrary.Default;
EmailLibrary.Default = Layer.mock(EmailLibrary, {
  list: () =>
    Effect.sync(() => {
      localLibraryCalls.push({ method: "list", args: [] });
      return [
        {
          emailId: syntheticOwnEmailId,
          title: "Local Reusable Email",
          publishedVersion: 2,
        },
      ];
    }),
  read: (emailId, locale) =>
    Effect.sync(() => {
      localLibraryCalls.push({ method: "read", args: [emailId, locale] });
      if (emailId !== syntheticOwnEmailId) return Option.none();
      return Option.some({
        emailId,
        title: "Local Reusable Email",
        draft: localDecodedDraft,
        publishedVersion: 2,
        publishedImageSources: [],
        discounts: [
          {
            id: storedDiscountIdSchema.make(
              "11111111-1111-4111-8111-111111111112"
            ),
            label: "Local Discount",
          },
        ],
        imageCloudName: syntheticLocalCloudName,
      });
    }),
  create: (title) =>
    Effect.gen(function* () {
      localLibraryCalls.push({ method: "create", args: [title] });
      yield* nameChangedRecord(syntheticCreatedEmailId);
      return { emailId: syntheticCreatedEmailId };
    }),
  write: (input) =>
    Effect.sync(() => {
      localLibraryCalls.push({ method: "write", args: [input] });
      return { publishedVersion: input.publish ? 3 : null };
    }),
  preview: (input) =>
    Effect.sync(() => {
      localLibraryCalls.push({ method: "preview", args: [input] });
      return { subject: "Local Preview", html: "<p>Local Preview</p>" };
    }),
});

const { loadEmailLibrary, loadReusableEmail } = await import(
  "./library/email-library-data.server"
);
const { createReusableEmail, writeReusableEmail } = await import(
  "./library/email-library-actions"
);
const { previewEmailDraft } = await import("./editor/preview-actions");
const { authorizeEmailImageUpload } = await import(
  "./editor/image-upload-actions"
);

const {
  disposables,
  openBootSession,
  openAdministrationPreview,
  runInInstalledPreview,
  expectLogsExcludeCredentials,
} = installedEmailLibraryPreviews(requestHeaders);

afterAll(() => {
  AdministrationActionLog.Live = originalActionLogLive;
  EmailLibrary.Default = originalEmailLibraryDefault;
});

interface StoredSyntheticEmail {
  readonly emailId: EmailId;
  readonly title: string;
  readonly draft: EmailDraft;
  readonly archived?: boolean;
  readonly publishedVersion: number | null;
  readonly publishedImageSources: ReadonlyArray<string>;
}

interface RecordedLibraryCall {
  readonly method: string;
  readonly locale: string | undefined;
  readonly args: unknown[];
}

interface InstalledEmailLibraryApiOptions extends AdministratorSessionOptions {
  readonly review?: boolean;
  readonly imageCloudName?: string;
  readonly initialEmails?: ReadonlyArray<StoredSyntheticEmail>;
  readonly nextCreatedId?: EmailId;
  readonly discounts?: ReadonlyArray<{
    readonly id: string;
    readonly labels: { readonly "cs-CZ": string; readonly "en-US": string };
  }>;
  readonly libraryOverrides?: Partial<EmailLibrary["Service"]>;
}

const decodeDraft = (encoded: typeof EmailDraft.Encoded): EmailDraft =>
  Schema.decodeUnknownSync(EmailDraft)(encoded);

const makeSyntheticEmailLibrary = (
  target: PreviewProofTarget,
  options: InstalledEmailLibraryApiOptions
) => {
  const imageCloudName = options.imageCloudName ?? syntheticOwnCloudName;
  const hostConfig = ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PUBLIC_ORIGIN: originOf(target),
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: imageCloudName,
  });
  const store = new Map<EmailId, StoredSyntheticEmail>(
    (
      options.initialEmails ?? [
        {
          emailId: syntheticOwnEmailId,
          title: "Own Preview Email",
          draft: decodeDraft(
            makePreviewableDraft(cloudImageUrl(imageCloudName, "seeded.jpg"))
          ),
          publishedVersion: 2,
          publishedImageSources: [cloudImageUrl(imageCloudName, "seeded.jpg")],
        },
        {
          emailId: syntheticArchivedEmailId,
          title: "Archived Preview Email",
          draft: decodeDraft(syntheticMinimalDraft),
          archived: true,
          publishedVersion: 1,
          publishedImageSources: [],
        },
      ]
    ).map((entry) => [entry.emailId, entry])
  );
  const discounts = options.discounts ?? [
    {
      id: "11111111-1111-4111-8111-111111111111",
      labels: { "cs-CZ": "Sleva podzim", "en-US": "Autumn discount" },
    },
  ];
  let createdSequence = 0;
  const libraryCalls: RecordedLibraryCall[] = [];
  let imageUploadCalls = 0;

  const record = (method: string, args: unknown[]) =>
    Effect.flatMap(Effect.serviceOption(Caller), (caller) =>
      Effect.sync(() => {
        libraryCalls.push({
          method,
          locale: Option.isSome(caller) ? caller.value.locale : undefined,
          args,
        });
      })
    );

  const service: EmailLibrary["Service"] = {
    list: () =>
      record("list", []).pipe(
        Effect.andThen(
          options.libraryOverrides?.list
            ? options.libraryOverrides.list()
            : Effect.sync(() =>
                [...store.values()]
                  .filter((entry) => !entry.archived)
                  .sort(
                    (left, right) =>
                      left.title.localeCompare(right.title) ||
                      left.emailId.localeCompare(right.emailId)
                  )
                  .map(({ emailId, title, publishedVersion }) => ({
                    emailId,
                    title,
                    publishedVersion,
                  }))
              )
        )
      ),
    read: (emailId, locale) =>
      record("read", [emailId, locale]).pipe(
        Effect.andThen(
          options.libraryOverrides?.read
            ? options.libraryOverrides.read(emailId, locale)
            : Effect.sync(() => {
                const entry = store.get(emailId);
                if (!entry || entry.archived) return Option.none();
                const labelsLocale = locale === "cs-CZ" ? "cs-CZ" : "en-US";
                return Option.some({
                  emailId: entry.emailId,
                  title: entry.title,
                  draft: entry.draft,
                  publishedVersion: entry.publishedVersion,
                  publishedImageSources: [...entry.publishedImageSources],
                  discounts: discounts
                    .map(({ id, labels }) => ({
                      id: storedDiscountIdSchema.make(id),
                      label: labels[labelsLocale],
                    }))
                    .sort((first, second) =>
                      first.label.localeCompare(second.label, locale)
                    ),
                  imageCloudName,
                });
              })
        )
      ),
    create: (title) =>
      record("create", [title]).pipe(
        Effect.andThen(
          options.libraryOverrides?.create
            ? options.libraryOverrides.create(title)
            : Effect.gen(function* () {
                createdSequence += 1;
                const emailId =
                  createdSequence === 1 && options.nextCreatedId
                    ? options.nextCreatedId
                    : EmailId.make(
                        `01980000-0000-7000-8000-${String(300 + createdSequence).padStart(12, "0")}`
                      );
                store.set(emailId, {
                  emailId,
                  title,
                  draft: decodeDraft(syntheticMinimalDraft),
                  publishedVersion: null,
                  publishedImageSources: [],
                });
                yield* nameChangedRecord(emailId);
                return { emailId };
              })
        )
      ),
    write: (input) =>
      record("write", [input]).pipe(
        Effect.andThen(
          options.libraryOverrides?.write
            ? options.libraryOverrides.write(input)
            : Effect.gen(function* () {
                const current = store.get(input.emailId);
                if (!current) {
                  return yield* new EmailNotFound({ emailId: input.emailId });
                }
                if (input.publish) {
                  const nextVersion = (current.publishedVersion ?? 0) + 1;
                  store.set(input.emailId, {
                    ...current,
                    draft: input.draft,
                    publishedVersion: nextVersion,
                  });
                  return { publishedVersion: nextVersion };
                }
                store.set(input.emailId, {
                  ...current,
                  draft: input.draft,
                });
                return { publishedVersion: null };
              })
        )
      ),
    preview: (input) =>
      record("preview", [input]).pipe(
        Effect.andThen(
          options.libraryOverrides?.preview
            ? options.libraryOverrides.preview(input)
            : backendPreviewEmailDraft(input).pipe(
                Effect.provide(ConfigProvider.layer(hostConfig))
              )
        )
      ),
  };

  const handlers = adminEmailsRpcHandlersWith((effect) =>
    Effect.provideService(effect, CampaignImageService, {
      authorizeUpload: Effect.sync(() => {
        imageUploadCalls += 1;
        throw new Error("image upload must not run in email library preview");
      }),
    })
  ).pipe(Layer.provide(Layer.succeed(EmailLibrary, service)));

  return {
    handlers,
    store,
    libraryCalls,
    imageUploadCalls: () => imageUploadCalls,
  };
};

const openInstalledEmailLibraryPreview = (
  target: PreviewProofTarget,
  options: InstalledEmailLibraryApiOptions
) => {
  const adminAccess = recordAdministratorAccess({
    ...options,
    isReviewAccount: () => Effect.succeed(options.review ?? false),
  });
  const library = makeSyntheticEmailLibrary(target, options);
  const answer = serveEmailLibraryRpcApi(
    target,
    disposables,
    library.handlers,
    adminAccess.layer
  );
  return openAdministrationPreview(target, {
    ...adminAccess,
    ...library,
    answer,
  });
};

const adminAccountId = customerAccountIdSchema.make(syntheticAdminUser.id);
const otherAdminAccountId = customerAccountIdSchema.make(
  syntheticOtherAdminUser.id
);

const libraryHref = administrationHref(
  "/[locale]/admin/email-campaigns/library"
);
const detailHref = (emailId: EmailId) =>
  administrationHref("/[locale]/admin/email-campaigns/library/[emailId]", {
    emailId,
  });
const newCampaignHref = administrationHref(
  "/[locale]/admin/email-campaigns/new"
);
const campaignsHref = administrationHref("/[locale]/admin/email-campaigns");

const expectFailedClosed = async <A>(load: () => Promise<A>) => {
  const error = await load().then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(error).toBeDefined();
  const digest = Predicate.hasProperty(error, "digest")
    ? error.digest
    : undefined;
  expect(digest).not.toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  expect(
    Predicate.isString(digest) && digest.startsWith("NEXT_REDIRECT;")
  ).toBe(false);
};

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expectNoWebsiteProviders();
  expect(localLibraryCalls).toEqual([]);
  expect(localActionLog.actions()).toEqual([]);
  expect(localImageAuthorizeCalls).toBe(0);
  expect(localEmailLayerBuilds).toBe(0);
};

beforeEach(() => {
  access.reset();
  currentLocale = "cs-CZ";
  connectionCalls = 0;
  updatedTags.length = 0;
  revalidatedPaths.length = 0;
  localLibraryCalls.length = 0;
  localImageAuthorizeCalls = 0;
  localEmailLayerBuilds = 0;
  localActionLog.reset();
});

describe("installed preview reusable email library reads", () => {
  test("routes list and read over the paired API with allowlisted cookie, per-request grant check, locale-scoped discounts, and zero local execution", async () => {
    access.set("signed-out");
    const preview = await openInstalledEmailLibraryPreview(own, {
      getSession: async (headers) => {
        if (headers.get("cookie") === syntheticSessionCookie) {
          return { user: syntheticAdminUser };
        }
        if (headers.get("cookie") === syntheticOtherSessionCookie) {
          return { user: syntheticOtherAdminUser };
        }
        return null;
      },
      hasGrant: (lookup) =>
        Effect.succeed(
          lookup.role === "administrator" &&
            (lookup.accountId === adminAccountId ||
              lookup.accountId === otherAdminAccountId)
        ),
    });

    const csHeaders = new Headers({
      cookie: syntheticNoisyCookies,
      "x-deskohub-administration-path": "/cs-CZ/admin/email-campaigns/library",
    });
    const enHeaders = new Headers({
      cookie: syntheticOtherSessionCookie,
      "x-deskohub-administration-path": `/en-US/admin/email-campaigns/library/${syntheticOwnEmailId}`,
    });

    const results = await withAmbientEnv(
      {
        WORKSPACE_ADMIN_TRANSPORT: "local",
        NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: syntheticLocalCloudName,
      },
      async () => {
        const list = await runInInstalledPreview(preview, csHeaders, () =>
          loadEmailLibrary()
        );
        const csDetail = await runInInstalledPreview(preview, csHeaders, () =>
          loadReusableEmail(syntheticOwnEmailId)
        );
        const missingOutcome = await runInInstalledPreview(
          preview,
          csHeaders,
          () => pageOutcome(() => loadReusableEmail(syntheticMissingEmailId))
        );
        const archivedOutcome = await runInInstalledPreview(
          preview,
          csHeaders,
          () => pageOutcome(() => loadReusableEmail(syntheticArchivedEmailId))
        );
        const emptyIdOutcome = await runInInstalledPreview(
          preview,
          csHeaders,
          () => pageOutcome(() => loadReusableEmail(""))
        );
        currentLocale = "en-US";
        const enDetail = await runInInstalledPreview(
          preview,
          enHeaders,
          () => loadReusableEmail(syntheticOwnEmailId),
          `/en-US/admin/email-campaigns/library/${syntheticOwnEmailId}`
        );
        return {
          list,
          csDetail,
          missingOutcome,
          archivedOutcome,
          emptyIdOutcome,
          enDetail,
        };
      }
    );

    expect(results.list).toEqual([
      {
        emailId: syntheticOwnEmailId,
        title: "Own Preview Email",
        publishedVersion: 2,
      },
    ]);
    expect(results.csDetail).toEqual({
      emailId: syntheticOwnEmailId,
      title: "Own Preview Email",
      draft: makePreviewableDraft(
        cloudImageUrl(syntheticOwnCloudName, "seeded.jpg")
      ),
      publishedVersion: 2,
      publishedImageSources: [
        cloudImageUrl(syntheticOwnCloudName, "seeded.jpg"),
      ],
      discounts: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          label: "Sleva podzim",
        },
      ],
      imageCloudName: syntheticOwnCloudName,
    });
    expect(results.enDetail.discounts).toEqual([
      {
        id: "11111111-1111-4111-8111-111111111111",
        label: "Autumn discount",
      },
    ]);
    expect(results.missingOutcome).toEqual({ kind: "not-found" });
    expect(results.archivedOutcome).toEqual({ kind: "not-found" });
    expect(results.emptyIdOutcome).toEqual({ kind: "not-found" });

    expect(connectionCalls).toBe(6);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(preview.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticOtherSessionCookie,
    ]);
    expect(
      preview.api.sessionQueries.every(
        (query) =>
          query.disableRefresh === true && query.disableCookieCache === true
      )
    ).toBe(true);
    expect(preview.api.grantLookups).toEqual([
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: otherAdminAccountId, role: "administrator" },
    ]);
    // Empty rawId checks session & grant on the paired API via list without calling read.
    expect(
      preview.api.libraryCalls.map(({ method, locale, args }) => ({
        method,
        locale,
        args,
      }))
    ).toEqual([
      { method: "list", locale: "cs-CZ", args: [] },
      { method: "read", locale: "cs-CZ", args: [syntheticOwnEmailId, "cs-CZ"] },
      {
        method: "read",
        locale: "cs-CZ",
        args: [syntheticMissingEmailId, "cs-CZ"],
      },
      {
        method: "read",
        locale: "cs-CZ",
        args: [syntheticArchivedEmailId, "cs-CZ"],
      },
      { method: "list", locale: "cs-CZ", args: [] },
      { method: "read", locale: "en-US", args: [syntheticOwnEmailId, "en-US"] },
    ]);
    expect(preview.api.imageUploadCalls()).toBe(0);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("redirects signed-out and unverified callers to sign-in on list, detail, and empty-id reads", async () => {
    access.set("administrator");
    const preview = await openInstalledEmailLibraryPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: { ...syntheticAdminUser, emailVerified: false } }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const cases: ReadonlyArray<
      readonly [string, () => Promise<unknown>, string]
    > = [
      [
        "/cs-CZ/admin/email-campaigns/library",
        () => loadEmailLibrary(),
        `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/email-campaigns/library")}`,
      ],
      [
        `/en-US/admin/email-campaigns/library/${syntheticOwnEmailId}`,
        () => loadReusableEmail(syntheticOwnEmailId),
        `/en-US/auth/sign-in?returnTo=${encodeURIComponent(`/en-US/admin/email-campaigns/library/${syntheticOwnEmailId}`)}`,
      ],
      [
        "/cs-CZ/admin/email-campaigns/library",
        () => loadReusableEmail(""),
        `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/email-campaigns/library")}`,
      ],
    ];

    for (const cookie of [undefined, syntheticSessionCookie]) {
      for (const [path, load, expectedLocation] of cases) {
        const headers = new Headers({
          "x-deskohub-administration-path": path,
          ...(cookie && { cookie }),
        });
        expect(
          await runInInstalledPreview(
            preview,
            headers,
            () => pageOutcome(load),
            path
          )
        ).toEqual({ kind: "redirect", location: expectedLocation });
      }
    }

    expect(preview.api.libraryCalls).toEqual([]);
    expect(preview.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("answers 404 for non-administrators, pending-deletion accounts, and review accounts on all reads including empty id", async () => {
    access.set("administrator");
    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/email-campaigns/library",
    });

    const nonAdmin = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    const reviewAccount = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      review: true,
    });

    const reads: ReadonlyArray<() => Promise<unknown>> = [
      () => loadEmailLibrary(),
      () => loadReusableEmail(syntheticOwnEmailId),
      () => loadReusableEmail(""),
    ];

    for (const preview of [nonAdmin, pendingDeletion, reviewAccount]) {
      for (const load of reads) {
        expect(
          await runInInstalledPreview(preview, headers, () => pageOutcome(load))
        ).toEqual({ kind: "not-found" });
      }
      expect(preview.api.libraryCalls).toEqual([]);
    }

    expect(nonAdmin.api.grantLookups).toHaveLength(reads.length);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expect(reviewAccount.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
  });

  test("isolates two sibling hosts concurrently and enforces immediate grant revocation on reads", async () => {
    let ownGranted = true;
    const ownPreview = await openInstalledEmailLibraryPreview(own, {
      imageCloudName: syntheticOwnCloudName,
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledEmailLibraryPreview(sibling, {
      imageCloudName: syntheticSiblingCloudName,
      initialEmails: [
        {
          emailId: syntheticSiblingEmailId,
          title: "Sibling Preview Email",
          draft: decodeDraft(
            makePreviewableDraft(
              cloudImageUrl(syntheticSiblingCloudName, "sibling.jpg")
            )
          ),
          publishedVersion: 5,
          publishedImageSources: [
            cloudImageUrl(syntheticSiblingCloudName, "sibling.jpg"),
          ],
        },
      ],
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/email-campaigns/library",
    });

    const [ownList, siblingList, ownEmail, siblingEmail] = await Promise.all([
      runInInstalledPreview(ownPreview, headers, () => loadEmailLibrary()),
      runInInstalledPreview(siblingPreview, headers, () => loadEmailLibrary()),
      runInInstalledPreview(ownPreview, headers, () =>
        loadReusableEmail(syntheticOwnEmailId)
      ),
      runInInstalledPreview(siblingPreview, headers, () =>
        loadReusableEmail(syntheticSiblingEmailId)
      ),
    ]);

    expect(ownList.map(({ title }) => title)).toEqual(["Own Preview Email"]);
    expect(siblingList.map(({ title }) => title)).toEqual([
      "Sibling Preview Email",
    ]);
    expect(ownEmail.imageCloudName).toBe(syntheticOwnCloudName);
    expect(siblingEmail.imageCloudName).toBe(syntheticSiblingCloudName);

    // Revoking grant on own takes effect on the very next read while sibling stays open.
    ownGranted = false;
    expect(
      await runInInstalledPreview(ownPreview, headers, () =>
        pageOutcome(() => loadEmailLibrary())
      )
    ).toEqual({ kind: "not-found" });
    expect(
      await runInInstalledPreview(ownPreview, headers, () =>
        pageOutcome(() => loadReusableEmail(syntheticOwnEmailId))
      )
    ).toEqual({ kind: "not-found" });
    expect(
      await runInInstalledPreview(siblingPreview, headers, () =>
        loadEmailLibrary()
      )
    ).toHaveLength(1);
    expectNoLocalExecution();
  });

  test("fails closed on backend failures, grant errors, malformed draft JSON, tampered headers, unsupported API, closed preview, and escaped callbacks", async () => {
    access.set("administrator");
    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/email-campaigns/library",
    });

    const unavailable = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      libraryOverrides: {
        list: () => Effect.die("synthetic library outage"),
        read: () => Effect.die("synthetic library outage"),
      },
    });
    const grantFails = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select 1",
            params: [],
            cause: Cause.fail(new Error("Synthetic grant lookup failure")),
          })
        ),
    });
    const tampered = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    const baseAnswer = tampered.world.provider.answer;
    tampered.world.provider.answer = async (request) => {
      const response = await baseAnswer(request);
      if (request.method !== "POST") return response;
      const nextHeaders = new Headers(response.headers);
      nextHeaders.set(backendRevisionHeader, "0".repeat(40));
      nextHeaders.set(
        previewGenerationHeader,
        response.headers.get(previewGenerationHeader) ?? ""
      );
      return new Response(response.body, {
        status: response.status,
        headers: nextHeaders,
      });
    };

    const reads: ReadonlyArray<() => Promise<unknown>> = [
      () => loadEmailLibrary(),
      () => loadReusableEmail(syntheticOwnEmailId),
      () => loadReusableEmail(""),
    ];

    for (const preview of [unavailable, grantFails, tampered]) {
      for (const load of reads) {
        await expectFailedClosed(() =>
          runInInstalledPreview(preview, headers, load)
        );
      }
    }

    // Drifted backend returning malformed draft JSON fails closed without local fallback.
    const driftedAccess = recordAdministratorAccess({
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });
    const driftedHandlers = AdminEmailsRpcs.toLayer(
      AdminEmailsRpcs.of({
        "AdminEmails.authorizeImageUpload": () => Effect.die("unused"),
        "AdminEmails.listLibrary": () => Effect.succeed([]),
        "AdminEmails.getReusableEmail": () =>
          Effect.succeed({
            kind: "found" as const,
            email: {
              emailId: syntheticOwnEmailId,
              title: "Drifted Draft",
              draft: { templateKey: "drifted-unknown-template" },
              publishedVersion: null,
              publishedImageSources: [],
              discounts: [],
            },
          }),
        "AdminEmails.createReusableEmail": () => Effect.die("unused"),
        "AdminEmails.writeReusableEmail": () => Effect.die("unused"),
        "AdminEmails.previewDraft": () => Effect.die("unused"),
      })
    );
    const driftedPreview = await openAdministrationPreview(own, {
      answer: serveEmailLibraryRpcApi(
        own,
        disposables,
        driftedHandlers,
        driftedAccess.layer
      ),
    });
    await expectFailedClosed(() =>
      runInInstalledPreview(driftedPreview, headers, () =>
        loadReusableEmail(syntheticOwnEmailId)
      )
    );

    // Paired API lacking AdminEmails RPCs fails closed even without a session cookie.
    const records = recordsFor(bindingFor(own));
    const bareWorld = bootWorld(own, records);
    const { session: bareSession } = await openBootSession(
      bareWorld,
      bareWorld.dependencies,
      conflictingAmbientConfig
    );
    await expectFailedClosed(() =>
      runInInstalledPreview(
        { session: bareSession, origin: originOf(own) },
        new Headers({
          "x-deskohub-administration-path":
            "/cs-CZ/admin/email-campaigns/library",
        }),
        () => loadEmailLibrary()
      )
    );

    // Closed preview and escaped callback refuse without sending RPCs or falling back locally.
    const closing = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    let lateRun: (() => Promise<void>) | undefined;
    await runInInstalledPreview(closing, headers, async () => {
      await closing.close();
      for (const load of reads) {
        await expectFailedClosed(load);
      }
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(async () => {
        await expectFailedClosed(() => loadEmailLibrary());
      });
      lateRun = () => {
        gate.resolve();
        return pending;
      };
    });
    await lateRun?.();
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("installed preview reusable email writes and draft preview", () => {
  test("creates, saves, publishes, reads back, and previews drafts via the paired API with host-scoped cloud images, revalidation, remote audit, and zero local execution", async () => {
    access.set("signed-out");
    const preview = await openInstalledEmailLibraryPreview(own, {
      imageCloudName: syntheticOwnCloudName,
      nextCreatedId: syntheticCreatedEmailId,
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      hasGrant: (lookup) =>
        Effect.succeed(
          lookup.accountId === adminAccountId && lookup.role === "administrator"
        ),
    });

    const ownImage = cloudImageUrl(syntheticOwnCloudName, "own.jpg");
    const localAmbientImage = cloudImageUrl(
      syntheticLocalCloudName,
      "ambient.jpg"
    );
    const updatedDraft = makePreviewableDraft(ownImage, localAmbientImage);

    const headers = new Headers({
      cookie: syntheticNoisyCookies,
      referer: `${preview.origin}/cs-CZ/admin/email-campaigns/library`,
      "x-deskohub-administration-path": "/cs-CZ/admin/email-campaigns/library",
    });

    const outcome = await withAmbientEnv(
      {
        WORKSPACE_ADMIN_TRANSPORT: "local",
        NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: syntheticLocalCloudName,
      },
      () =>
        runInInstalledPreview(preview, headers, async () => {
          const created = await createReusableEmail({
            title: "  Autumn Announcement  ",
          });
          const saved = await writeReusableEmail({
            emailId: syntheticCreatedEmailId,
            draft: updatedDraft,
            publish: false,
          });
          const published = await writeReusableEmail({
            emailId: syntheticCreatedEmailId,
            draft: updatedDraft,
            publish: true,
          });
          const loaded = await loadReusableEmail(syntheticCreatedEmailId);
          const samplePreview = await previewEmailDraft({
            draft: updatedDraft,
            locale: "cs-CZ",
          });
          const preparedPreview = await previewEmailDraft({
            draft: updatedDraft,
            locale: "en-US",
            values: { first_name: { _tag: "Resolved", value: "Jana" } },
            omittedFields: ["offer.expiresAt"],
          });
          const mismatchedPreview = await previewEmailDraft({
            draft: updatedDraft,
            locale: "en-US",
            values: {
              first_name: { _tag: "Resolved", value: { name: "Jana" } },
            },
          });
          return {
            created,
            saved,
            published,
            loaded,
            samplePreview,
            preparedPreview,
            mismatchedPreview,
          };
        })
    );

    expect(outcome.created).toEqual({
      data: { emailId: syntheticCreatedEmailId },
    });
    expect(outcome.saved).toEqual({ data: { publishedVersion: null } });
    expect(outcome.published).toEqual({ data: { publishedVersion: 1 } });
    expect(outcome.loaded.title).toBe("Autumn Announcement");
    expect(outcome.loaded.publishedVersion).toBe(1);
    expect(outcome.loaded.draft).toEqual(updatedDraft);

    // Paired API renders preview against its own cloud name, stripping ambient website cloud and foreign images.
    expect(outcome.samplePreview.data?.subject).toBe("Ahoj [displayName]");
    expect(outcome.samplePreview.data?.html).toContain(emailDiscountSampleCode);
    expect(outcome.samplePreview.data?.html).toContain(ownImage);
    expect(outcome.samplePreview.data?.html).not.toContain(localAmbientImage);
    expect(outcome.samplePreview.data?.html).not.toContain(
      syntheticForeignImage
    );

    expect(outcome.preparedPreview.data?.subject).toBe("Hello Jana");
    expect(outcome.preparedPreview.data?.html).toContain(ownImage);
    expect(outcome.preparedPreview.data?.html).not.toContain(localAmbientImage);
    expect(outcome.mismatchedPreview.data).toBeUndefined();
    expect(outcome.mismatchedPreview.serverError).toBe(
      m.emailsActionFailedUnexpectedly({}, { locale: "cs-CZ" })
    );
    expect(
      preview.api.libraryCalls
        .filter(({ method }) => method === "preview")
        .map(({ args }) => args[0])
    ).toEqual([
      expect.objectContaining({ locale: "cs-CZ" }),
      expect.objectContaining({
        locale: "en-US",
        omittedFields: ["offer.expiresAt"],
      }),
      expect.objectContaining({ locale: "en-US" }),
    ]);

    expect(revalidatedPaths).toEqual([
      libraryHref,
      libraryHref,
      detailHref(syntheticCreatedEmailId),
      libraryHref,
      detailHref(syntheticCreatedEmailId),
      newCampaignHref,
      campaignsHref,
    ]);
    // Only mutations record remote audit entries; read and previewDraft record none.
    expect(
      preview.api.actionLog
        .actions()
        .map(({ operation, changedRecordId, caller, end }) => ({
          operation,
          changedRecordId,
          actorAccountId: caller.actor.accountId,
          outcome: end?.outcome,
        }))
    ).toEqual([
      {
        operation: "AdminEmails.createReusableEmail",
        changedRecordId: syntheticCreatedEmailId,
        actorAccountId: adminAccountId,
        outcome: "succeeded",
      },
      {
        operation: "AdminEmails.writeReusableEmail",
        changedRecordId: syntheticCreatedEmailId,
        actorAccountId: adminAccountId,
        outcome: "succeeded",
      },
      {
        operation: "AdminEmails.writeReusableEmail",
        changedRecordId: syntheticCreatedEmailId,
        actorAccountId: adminAccountId,
        outcome: "succeeded",
      },
    ]);
    expect(preview.api.imageUploadCalls()).toBe(0);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("replays invalidated cache tags returned by installed email mutations", async () => {
    const tag = workspaceCacheTag(workspaceCacheTags.reservations);
    const taggedAccess = recordAdministratorAccess({
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });
    const taggedHandlers = AdminEmailsRpcs.toLayer(
      AdminEmailsRpcs.of({
        "AdminEmails.authorizeImageUpload": () => Effect.die("unused"),
        "AdminEmails.listLibrary": () => Effect.succeed([]),
        "AdminEmails.getReusableEmail": () =>
          Effect.succeed({ kind: "missing" as const }),
        "AdminEmails.createReusableEmail": () =>
          nameChangedRecord(syntheticCreatedEmailId).pipe(
            Effect.as({
              result: { emailId: syntheticCreatedEmailId },
              invalidated: [tag],
            })
          ),
        "AdminEmails.writeReusableEmail": () =>
          Effect.succeed({
            result: { publishedVersion: 2 },
            invalidated: [tag],
          }),
        "AdminEmails.previewDraft": () => Effect.die("unused"),
      })
    );
    const preview = await openAdministrationPreview(own, {
      answer: serveEmailLibraryRpcApi(
        own,
        disposables,
        taggedHandlers,
        taggedAccess.layer
      ),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/en-US/admin/email-campaigns/library`,
    });

    await runInInstalledPreview(preview, headers, async () => {
      expect(await createReusableEmail({ title: "Tagged" })).toEqual({
        data: { emailId: syntheticCreatedEmailId },
      });
      expect(
        await writeReusableEmail({
          emailId: syntheticCreatedEmailId,
          draft: syntheticMinimalDraft,
          publish: true,
        })
      ).toEqual({ data: { publishedVersion: 2 } });
    });

    expect(updatedTags).toEqual([tag, tag]);
    expectNoLocalExecution();
  });

  test("maps domain write failures to localized copy and rejects invalid inputs before sending any RPC", async () => {
    let writeMode: "not-found" | "publication-invalid" | "image-not-allowed" =
      "not-found";
    const preview = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      libraryOverrides: {
        write: ({ emailId }) => {
          if (writeMode === "not-found") {
            return Effect.fail(new EmailNotFound({ emailId }));
          }
          if (writeMode === "publication-invalid") {
            return Effect.fail(new EmailPublicationInvalid({ emailId }));
          }
          return Effect.fail(
            new EmailImageNotAllowed({
              source: syntheticForeignImage,
              componentId: "foreign",
            })
          );
        },
      },
    });

    const enHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/en-US/admin/email-campaigns/library`,
    });
    const csHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/cs-CZ/admin/email-campaigns/library`,
    });

    await runInInstalledPreview(preview, enHeaders, async () => {
      // Invalid inputs fail validation before reaching the paired API.
      expect(await createReusableEmail({ title: "   " })).toHaveProperty(
        "validationErrors"
      );
      expect(
        await writeReusableEmail({
          emailId: "",
          draft: syntheticMinimalDraft,
          publish: false,
        })
      ).toHaveProperty("validationErrors");
      const draftWithUnknownKey = { ...syntheticMinimalDraft, extra: true };
      const previewValidation = await previewEmailDraft({
        draft: draftWithUnknownKey,
        locale: "en-US",
      });
      expect(previewValidation.validationErrors?.fieldErrors?.draft).toEqual([
        expect.any(String),
      ]);
      expect(preview.api.libraryCalls).toEqual([]);

      // Domain refusals map to localized public copy without revalidation.
      writeMode = "not-found";
      expect(
        await writeReusableEmail({
          emailId: syntheticMissingEmailId,
          draft: syntheticMinimalDraft,
          publish: false,
        })
      ).toEqual({
        serverError: m.emailsLibraryNotFound({}, { locale: "en-US" }),
      });

      writeMode = "publication-invalid";
      expect(
        await writeReusableEmail({
          emailId: syntheticOwnEmailId,
          draft: syntheticMinimalDraft,
          publish: true,
        })
      ).toEqual({
        serverError: m.emailsLibraryPublicationInvalid({}, { locale: "en-US" }),
      });

      writeMode = "image-not-allowed";
      expect(
        await writeReusableEmail({
          emailId: syntheticOwnEmailId,
          draft: syntheticMinimalDraft,
          publish: true,
        })
      ).toEqual({
        serverError: m.emailsLibraryPublicationInvalid({}, { locale: "en-US" }),
      });
    });

    await runInInstalledPreview(preview, csHeaders, async () => {
      writeMode = "publication-invalid";
      expect(
        await writeReusableEmail({
          emailId: syntheticOwnEmailId,
          draft: syntheticMinimalDraft,
          publish: true,
        })
      ).toEqual({
        serverError: m.emailsLibraryPublicationInvalid({}, { locale: "cs-CZ" }),
      });
    });

    expect(preview.api.libraryCalls).toHaveLength(4);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("refuses signed-out, unverified, non-admin, pending-deletion, and review callers on create, write, and preview without local fallback or revalidation", async () => {
    access.set("administrator");
    const signedOut = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => null,
    });
    const unverified = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, emailVerified: false },
      }),
    });
    const nonAdmin = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
      }),
    });
    const reviewAccount = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      review: true,
    });

    const unexpectedEn = m.emailsActionFailedUnexpectedly(
      {},
      { locale: "en-US" }
    );

    for (const preview of [
      signedOut,
      unverified,
      nonAdmin,
      pendingDeletion,
      reviewAccount,
    ]) {
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${preview.origin}/en-US/admin/email-campaigns/library`,
      });
      await runInInstalledPreview(preview, headers, async () => {
        expect(await createReusableEmail({ title: "Blocked" })).toEqual({
          serverError: unexpectedEn,
        });
        expect(
          await writeReusableEmail({
            emailId: syntheticOwnEmailId,
            draft: syntheticMinimalDraft,
            publish: true,
          })
        ).toEqual({ serverError: unexpectedEn });
        expect(
          await previewEmailDraft({
            draft: syntheticMinimalDraft,
            locale: "en-US",
          })
        ).toEqual({ serverError: unexpectedEn });
      });
      expect(preview.api.libraryCalls).toEqual([]);
      expect(preview.api.actionLog.actions()).toEqual([]);
      expect(preview.api.sessionQueries).toHaveLength(3);
    }

    expect(nonAdmin.api.grantLookups).toHaveLength(3);
    expect(signedOut.api.grantLookups).toEqual([]);
    expect(unverified.api.grantLookups).toEqual([]);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expect(reviewAccount.api.grantLookups).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("isolates sibling hosts for writes and previews, enforces grant loss immediately, never retries failed mutations, refuses closed previews, and keeps image uploads closed", async () => {
    let ownGranted = true;
    const ownPreview = await openInstalledEmailLibraryPreview(own, {
      imageCloudName: syntheticOwnCloudName,
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledEmailLibraryPreview(sibling, {
      imageCloudName: syntheticSiblingCloudName,
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });

    const ownHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${ownPreview.origin}/en-US/admin/email-campaigns/library`,
    });
    const siblingHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${siblingPreview.origin}/en-US/admin/email-campaigns/library`,
    });

    const ownImage = cloudImageUrl(syntheticOwnCloudName, "host-own.jpg");
    const siblingImage = cloudImageUrl(
      syntheticSiblingCloudName,
      "host-sibling.jpg"
    );
    const sharedDraft = makePreviewableDraft(ownImage, siblingImage);

    const [ownCreated, siblingCreated, ownRendered, siblingRendered] =
      await Promise.all([
        runInInstalledPreview(ownPreview, ownHeaders, () =>
          createReusableEmail({ title: "Own Created" })
        ),
        runInInstalledPreview(siblingPreview, siblingHeaders, () =>
          createReusableEmail({ title: "Sibling Created" })
        ),
        runInInstalledPreview(ownPreview, ownHeaders, () =>
          previewEmailDraft({ draft: sharedDraft, locale: "en-US" })
        ),
        runInInstalledPreview(siblingPreview, siblingHeaders, () =>
          previewEmailDraft({ draft: sharedDraft, locale: "en-US" })
        ),
      ]);

    expect(ownCreated.data?.emailId).toBeDefined();
    expect(siblingCreated.data?.emailId).toBeDefined();
    expect(
      [...ownPreview.api.store.values()].some(
        ({ title }) => title === "Own Created"
      )
    ).toBe(true);
    expect(
      [...ownPreview.api.store.values()].some(
        ({ title }) => title === "Sibling Created"
      )
    ).toBe(false);
    expect(
      [...siblingPreview.api.store.values()].some(
        ({ title }) => title === "Sibling Created"
      )
    ).toBe(true);
    expect(
      [...siblingPreview.api.store.values()].some(
        ({ title }) => title === "Own Created"
      )
    ).toBe(false);

    // Each host renders only its own cloud images and its own public origin footer.
    expect(ownRendered.data?.html).toContain(ownImage);
    expect(ownRendered.data?.html).toContain(originOf(own));
    expect(ownRendered.data?.html).not.toContain(siblingImage);
    expect(ownRendered.data?.html).not.toContain(originOf(sibling));
    expect(siblingRendered.data?.html).toContain(siblingImage);
    expect(siblingRendered.data?.html).toContain(originOf(sibling));
    expect(siblingRendered.data?.html).not.toContain(ownImage);
    expect(siblingRendered.data?.html).not.toContain(originOf(own));

    // Out-of-scope image upload stays refused inside installed preview without contacting API or local signer.
    const uploadResult = await runInInstalledPreview(
      ownPreview,
      ownHeaders,
      () => authorizeEmailImageUpload(undefined)
    );
    expect(uploadResult?.data).toBeUndefined();
    expect(uploadResult?.serverError).toBe(
      m.emailsEditorImageUploadFailed({}, { locale: "en-US" })
    );
    expect(ownPreview.api.imageUploadCalls()).toBe(0);

    // Grant loss on own takes effect immediately for create, write, and preview while sibling continues.
    ownGranted = false;
    const unexpectedEn = m.emailsActionFailedUnexpectedly(
      {},
      { locale: "en-US" }
    );
    await runInInstalledPreview(ownPreview, ownHeaders, async () => {
      expect(await createReusableEmail({ title: "After Revoke" })).toEqual({
        serverError: unexpectedEn,
      });
      expect(
        await writeReusableEmail({
          emailId: syntheticOwnEmailId,
          draft: syntheticMinimalDraft,
          publish: false,
        })
      ).toEqual({ serverError: unexpectedEn });
      expect(
        await previewEmailDraft({
          draft: syntheticMinimalDraft,
          locale: "en-US",
        })
      ).toEqual({ serverError: unexpectedEn });
    });
    expect(
      await runInInstalledPreview(siblingPreview, siblingHeaders, () =>
        previewEmailDraft({ draft: sharedDraft, locale: "en-US" })
      )
    ).toHaveProperty("data");

    // Failed mutations never retry (HTTP 500, HTTP 401, tampered revision header, AdminEmailsUnavailable).
    for (const mode of [
      "http-500",
      "http-401",
      "tampered",
      "unavailable",
    ] as const) {
      const failing = await openInstalledEmailLibraryPreview(own, {
        getSession: async () => ({ user: syntheticAdminUser }),
        libraryOverrides: {
          create: () => Effect.die(new AdminEmailsUnavailable()),
          write: () => Effect.die(new AdminEmailsUnavailable()),
          preview: () => Effect.die(new AdminEmailsUnavailable()),
        },
      });
      const emailPosts: string[] = [];
      const base = failing.world.provider.answer;
      failing.world.provider.answer = async (request) => {
        if (request.method !== "POST") return base(request);
        const body = await request.clone().text();
        if (body.includes("AdminEmails.")) {
          emailPosts.push(body);
        }
        if (mode === "http-500") return new Response("err", { status: 500 });
        if (mode === "http-401") return new Response("unauth", { status: 401 });
        const response = await base(request);
        if (mode === "tampered") {
          const nextHeaders = new Headers(response.headers);
          nextHeaders.set(backendRevisionHeader, "0".repeat(40));
          nextHeaders.set(
            previewGenerationHeader,
            response.headers.get(previewGenerationHeader) ?? ""
          );
          return new Response(response.body, {
            status: response.status,
            headers: nextHeaders,
          });
        }
        return response;
      };
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${failing.origin}/en-US/admin/email-campaigns/library`,
      });
      await runInInstalledPreview(failing, headers, async () => {
        expect(await createReusableEmail({ title: "No Retry" })).toEqual({
          serverError: unexpectedEn,
        });
        expect(
          await writeReusableEmail({
            emailId: syntheticOwnEmailId,
            draft: syntheticMinimalDraft,
            publish: true,
          })
        ).toEqual({ serverError: unexpectedEn });
        expect(
          await previewEmailDraft({
            draft: syntheticMinimalDraft,
            locale: "en-US",
          })
        ).toEqual({ serverError: unexpectedEn });
      });
      expect(emailPosts).toHaveLength(3);
    }

    // Closed preview sends zero RPCs and never falls back locally.
    const closing = await openInstalledEmailLibraryPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    await runInInstalledPreview(
      closing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${closing.origin}/en-US/admin/email-campaigns/library`,
      }),
      async () => {
        await closing.close();
        expect(await createReusableEmail({ title: "Closed" })).toEqual({
          serverError: unexpectedEn,
        });
        expect(
          await writeReusableEmail({
            emailId: syntheticOwnEmailId,
            draft: syntheticMinimalDraft,
            publish: false,
          })
        ).toEqual({ serverError: unexpectedEn });
        expect(
          await previewEmailDraft({
            draft: syntheticMinimalDraft,
            locale: "en-US",
          })
        ).toEqual({ serverError: unexpectedEn });
      }
    );
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("ordinary local reusable email library path outside installed previews", () => {
  test("continues to run local reads, actions, preview, authorization, and single local audit recording", async () => {
    const headers = new Headers({
      referer: "https://deskohub.test/en-US/admin/email-campaigns/library",
      "x-deskohub-administration-path": "/en-US/admin/email-campaigns/library",
    });

    await requestHeaders.run(headers, async () => {
      expect(await loadEmailLibrary()).toEqual([
        {
          emailId: syntheticOwnEmailId,
          title: "Local Reusable Email",
          publishedVersion: 2,
        },
      ]);
      expect(await loadReusableEmail(syntheticOwnEmailId)).toEqual({
        emailId: syntheticOwnEmailId,
        title: "Local Reusable Email",
        draft: syntheticMinimalDraft,
        publishedVersion: 2,
        publishedImageSources: [],
        discounts: [
          {
            id: storedDiscountIdSchema.make(
              "11111111-1111-4111-8111-111111111112"
            ),
            label: "Local Discount",
          },
        ],
        imageCloudName: syntheticLocalCloudName,
      });
      expect(await pageOutcome(() => loadReusableEmail(""))).toEqual({
        kind: "not-found",
      });
      expect(await createReusableEmail({ title: "Local Created" })).toEqual({
        data: { emailId: syntheticCreatedEmailId },
      });
      expect(
        await writeReusableEmail({
          emailId: syntheticOwnEmailId,
          draft: syntheticMinimalDraft,
          publish: true,
        })
      ).toEqual({ data: { publishedVersion: 3 } });
      expect(
        await previewEmailDraft({
          draft: syntheticMinimalDraft,
          locale: "en-US",
        })
      ).toEqual({
        data: { subject: "Local Preview", html: "<p>Local Preview</p>" },
      });

      // Unauthorized visitor still rejected locally without reaching EmailLibrary.
      access.set("not-administrator");
      expect(await pageOutcome(() => loadEmailLibrary())).toEqual({
        kind: "not-found",
      });
      expect(await createReusableEmail({ title: "Blocked" })).toEqual({
        serverError: m.emailsActionFailedUnexpectedly({}, { locale: "en-US" }),
      });
    });

    expect(access.reads()).toBeGreaterThan(0);
    expect(localLibraryCalls.map(({ method }) => method)).toEqual([
      "list",
      "read",
      "create",
      "write",
      "preview",
    ]);
    expect(
      localActionLog
        .actions()
        .map(({ operation, changedRecordId, caller, end }) => ({
          operation,
          changedRecordId,
          actorAccountId: caller.actor.accountId,
          outcome: end?.outcome,
        }))
    ).toEqual([
      {
        operation: "AdminEmails.createReusableEmail",
        changedRecordId: syntheticCreatedEmailId,
        actorAccountId: access.administrator.accountId,
        outcome: "succeeded",
      },
      {
        operation: "AdminEmails.writeReusableEmail",
        changedRecordId: syntheticOwnEmailId,
        actorAccountId: access.administrator.accountId,
        outcome: "succeeded",
      },
    ]);
    expect(revalidatedPaths).toEqual([
      libraryHref,
      libraryHref,
      detailHref(syntheticOwnEmailId),
      newCampaignHref,
      campaignsHref,
    ]);
  });
});
