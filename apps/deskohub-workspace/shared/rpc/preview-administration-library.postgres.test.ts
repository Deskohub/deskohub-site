import { describe, expect, test } from "bun:test";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { count, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  accountRoleGrants,
  emailCampaignDeliveryBatches,
  emailCampaignSends,
  emails,
  emailVersions,
} from "@/db/schema";
import { locales } from "@/features/i18n";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

const content = (title: string) =>
  ({
    purpose: "marketing",
    templateKey: "workspace",
    structure: [{ _tag: "Paragraph", id: "intro", textKey: "intro" }],
    translations: Object.fromEntries(
      locales.map((language) => [
        language,
        {
          subject: [{ _tag: "Text" as const, text: title }],
          preheader: [],
          texts: {
            intro: [
              { _tag: "Text" as const, text: `Synthetic ${language} edition` },
            ],
          },
        },
      ])
    ),
    values: [],
  }) as const;

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Reusable email library on installed previews",
  () => {
    test("each administrator edits and previews only the local document and never sends it", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstBystander,
          secondBystander,
          firstCustomer,
          secondCustomer,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const { loadEmailLibrary, loadReusableEmail } = await import(
            "@/features/emails/admin/library/email-library-data.server"
          );
          const { createReusableEmail, writeReusableEmail } = await import(
            "@/features/emails/admin/library/email-library-actions"
          );
          const { previewEmailDraft } = await import(
            "@/features/emails/admin/editor/preview-actions"
          );
          const check = (
            application: typeof one,
            actor: typeof firstBystander,
            visitor: typeof firstCustomer,
            sibling: typeof firstBystander,
            otherId?: string
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const first = application === one;
                const locale = first ? "en-US" : "cs-CZ";
                const website = actor.web(routes);
                const active = (first ? firstSuite : secondSuite).database.db;
                const other = (first ? secondSuite : firstSuite).database.db;
                const documents = (db: typeof active) =>
                  db
                    .select({ id: emails.id, title: emails.title })
                    .from(emails)
                    .orderBy(emails.id);
                const versions = (db: typeof active) =>
                  db
                    .select({
                      id: emailVersions.emailId,
                      version: emailVersions.versionNumber,
                    })
                    .from(emailVersions)
                    .orderBy(emailVersions.id);
                const deliveries = (db: typeof active) =>
                  Effect.all([
                    db.select({ rows: count() }).from(emailCampaignSends),
                    db
                      .select({ rows: count() })
                      .from(emailCampaignDeliveryBatches),
                  ]);
                const activeDeliveries = yield* deliveries(active);
                const otherDeliveries = yield* deliveries(other);
                const siblingDocuments = yield* documents(other);
                const siblingVersions = yield* versions(other);
                const title = first
                  ? "Synthetic first edition"
                  : "Synthetic second edition";
                const form = <A>(
                  web: typeof website,
                  run: () => Promise<A>,
                  calls: 1 | 2 = 2
                ) =>
                  runCheckoutAction(
                    web,
                    locale,
                    run,
                    "/admin/email-campaigns/library",
                    calls
                  );
                const create = (web: typeof website, calls: 1 | 2 = 2) =>
                  form(web, () => createReusableEmail({ title }), calls);
                const list = () =>
                  loadInstalledPage(website, locale, loadEmailLibrary);
                const draft = content(title);
                const preview = () =>
                  form(website, () => previewEmailDraft({ locale, draft }));
                const refuse = (web: typeof website, calls: 1 | 2 = 2) =>
                  Effect.gen(function* () {
                    const denied = yield* loadInstalledPage(
                      web,
                      locale,
                      async () =>
                        loadEmailLibrary().then(
                          () => false,
                          (cause: unknown) => {
                            if (!(cause instanceof Navigation)) throw cause;
                            return true;
                          }
                        )
                    );
                    expect(denied).toBe(true);
                    expect((yield* create(web, calls)).data).toBeUndefined();
                  });
                yield* refuse(website);
                yield* active.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                // With no session, the action stops after its session check.
                yield* refuse(routes.web(""), 1);
                yield* refuse(visitor.web(routes));
                yield* refuse(sibling.web(routes));
                const before = yield* list();
                expect(before.some((row) => row.title === title)).toBe(false);
                if (otherId) {
                  const hidden = yield* loadInstalledPage(
                    website,
                    locale,
                    async () =>
                      loadReusableEmail(otherId).then(
                        () => false,
                        (cause: unknown) => {
                          if (!(cause instanceof Navigation)) throw cause;
                          return !cause.location;
                        }
                      )
                  );
                  expect(hidden).toBe(true);
                }
                const created = (yield* create(website)).data;
                if (!created) throw new Error("Missing synthetic draft");
                const { emailId } = created;
                const save = (publish: boolean) =>
                  form(website, () =>
                    writeReusableEmail({ emailId, draft, publish })
                  );
                expect((yield* save(false)).data?.publishedVersion).toBeNull();
                const saved = yield* loadInstalledPage(website, locale, () =>
                  loadReusableEmail(emailId)
                );
                expect(saved.title).toBe(title);
                expect(saved.imageCloudName).toBeUndefined();
                expect(saved.publishedVersion).toBeNull();
                const rendered = (yield* preview()).data;
                expect(rendered?.subject).toBe(title);
                expect(
                  rendered?.html.includes(`Synthetic ${locale} edition`)
                ).toBe(true);
                expect((yield* save(true)).data?.publishedVersion).toBe(1);
                const after = yield* list();
                expect(
                  after
                    .filter((row) => row.emailId === emailId)
                    .map((row) => [row.title, row.publishedVersion])
                ).toEqual([[title, 1]]);
                expect(after.some((row) => row.emailId === otherId)).toBe(
                  false
                );
                const recorded = yield* documents(active);
                const published = yield* versions(active);
                expect(published.filter((row) => row.id === emailId)).toEqual([
                  { id: emailId, version: 1 },
                ]);
                yield* active
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* refuse(website);
                expect((yield* save(true)).data).toBeUndefined();
                expect((yield* preview()).data).toBeUndefined();
                expect(yield* documents(active)).toEqual(recorded);
                expect(yield* versions(active)).toEqual(published);
                expect(yield* documents(other)).toEqual(siblingDocuments);
                expect(yield* versions(other)).toEqual(siblingVersions);
                expect(yield* deliveries(active)).toEqual(activeDeliveries);
                expect(yield* deliveries(other)).toEqual(otherDeliveries);
                return emailId;
              })
            );
          const first = await check(
            one,
            firstBystander,
            firstCustomer,
            secondBystander
          );
          const second = await check(
            two,
            secondBystander,
            secondCustomer,
            firstBystander,
            first
          );
          expect(first).not.toBe(second);
          for (const host of [one, two]) {
            expect(host.tasks?.submitted.length).toBe(0);
            expect(host.tasks?.duplicates.length).toBe(0);
          }
        },
        { website: {} }
      );
    }, 120_000);
  }
);
