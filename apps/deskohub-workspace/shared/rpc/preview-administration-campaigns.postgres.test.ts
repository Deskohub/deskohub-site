import { describe, expect, test } from "bun:test";
import { CliMutationRequestId } from "@deskohub/workspace-admin-api";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { count, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  accountRoleGrants,
  emailCampaignAudiences,
  emailCampaignAutomationPreviews,
  emailCampaignDeliveryBatches,
  emailCampaignSends,
  emailCampaigns,
} from "@/db/schema";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Campaign drafts on installed previews",
  () => {
    test("the paired API keeps audiences and drafts on their own website and refuses sending and automation", async () => {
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
          const { runCampaignOperation } = await import(
            "@/features/email-campaigns/admin/campaign-operations.actions"
          );
          const { loadCampaignList } = await import(
            "@/features/email-campaigns/admin/campaign-list/campaign-list-page-data.server"
          );
          const { loadAudienceList } = await import(
            "@/features/email-campaigns/admin/audiences/audience-page-data.server"
          );
          const {
            loadAdminCampaign,
            loadAudienceBreadcrumbLabel,
            requireCampaignRouteId,
          } = await import(
            "@/features/email-campaigns/admin/campaign-page-data.server"
          );
          const check = (
            application: typeof one,
            actor: typeof firstBystander,
            visitor: typeof firstCustomer,
            sibling: typeof firstBystander,
            foreign?: string
          ) =>
            withFrontend(application, ({ routes }) =>
              Effect.gen(function* () {
                const first = application === one;
                const locale = first ? "en-US" : "cs-CZ";
                const website = actor.web(routes);
                const active = (first ? firstSuite : secondSuite).database.db;
                const other = (first ? secondSuite : firstSuite).database.db;
                const records = (db: typeof active) =>
                  Effect.all([
                    db
                      .select({
                        id: emailCampaignAudiences.id,
                        title: emailCampaignAudiences.title,
                      })
                      .from(emailCampaignAudiences)
                      .orderBy(emailCampaignAudiences.id),
                    db
                      .select({
                        id: emailCampaigns.id,
                        title: emailCampaigns.title,
                        status: emailCampaigns.status,
                        audienceId: emailCampaigns.audienceId,
                      })
                      .from(emailCampaigns)
                      .orderBy(emailCampaigns.id),
                  ]);
                const outbox = (db: typeof active) =>
                  Effect.all([
                    db.select({ rows: count() }).from(emailCampaignSends),
                    db
                      .select({ rows: count() })
                      .from(emailCampaignDeliveryBatches),
                    db
                      .select({ rows: count() })
                      .from(emailCampaignAutomationPreviews),
                  ]);
                const before = yield* records(active);
                const untouched = yield* records(other);
                const initialOutgoing = yield* outbox(active);
                const otherOutgoing = yield* outbox(other);
                const title = first
                  ? "Synthetic workshop"
                  : "Synthetic tournament";
                const audienceTitle = `${title} guests`;
                const createAudience = (
                  web: typeof website,
                  calls: 1 | 2 = 2
                ) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () =>
                      runCampaignOperation({
                        operation: "createCampaignAudience",
                        input: {
                          requestId: CliMutationRequestId.make(
                            crypto.randomUUID()
                          ),
                          audience: {
                            title: audienceTitle,
                            filter: {
                              _tag: "Group",
                              operator: "and",
                              filters: [],
                            },
                          },
                        },
                      }),
                    "/admin/email-audiences",
                    calls
                  );
                const countRecipients = (
                  web: typeof website,
                  calls: 1 | 2 = 2
                ) =>
                  runCheckoutAction(
                    web,
                    locale,
                    () =>
                      runCampaignOperation({
                        operation: "countCampaignAudienceRecipients",
                        input: {
                          filter: {
                            _tag: "Group",
                            operator: "and",
                            filters: [],
                          },
                        },
                      }),
                    "/admin/email-audiences",
                    calls
                  );
                const deny = (
                  web: typeof website,
                  calls: 1 | 2 = 2,
                  audienceId: string = crypto.randomUUID()
                ) =>
                  Effect.gen(function* () {
                    const denied = yield* loadInstalledPage(
                      web,
                      locale,
                      async () =>
                        loadAudienceBreadcrumbLabel(audienceId).then(
                          () => false,
                          (cause: unknown) => {
                            if (!(cause instanceof Navigation)) throw cause;
                            return true;
                          }
                        )
                    );
                    expect(denied).toBe(true);
                    expect(
                      (yield* createAudience(web, calls)).data
                    ).toMatchObject({
                      _tag: "Failure",
                      category: "OperationUnauthorized",
                      code: "administrator-required",
                    });
                    expect(
                      (yield* countRecipients(web, calls)).data
                    ).toMatchObject({
                      _tag: "Failure",
                      category: "OperationUnauthorized",
                      code: "administrator-required",
                    });
                  });
                yield* deny(website);
                yield* active.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                yield* deny(routes.web(""), 1);
                yield* deny(visitor.web(routes));
                yield* deny(sibling.web(routes));
                expect((yield* countRecipients(website)).data).toEqual({
                  _tag: "Success",
                  output: { totalRecipients: 1, marketingRecipients: 0 },
                });
                expect(yield* records(active)).toEqual(before);
                const created = (yield* createAudience(website)).data;
                expect(created?._tag).toBe("Success");
                if (created?._tag !== "Success")
                  throw new Error("Missing synthetic audience");
                const audienceId = created.output.id;
                const audiences = yield* loadInstalledPage(
                  website,
                  locale,
                  loadAudienceList,
                  { parallelBatches: [3] }
                );
                expect(audiences.map((a) => a.title)).toContain(audienceTitle);
                const form = <A>(run: () => Promise<A>, calls: 1 | 2 = 2) =>
                  runCheckoutAction(
                    website,
                    locale,
                    run,
                    "/admin/email-campaigns",
                    calls
                  );
                const saved = (yield* form(() =>
                  runCampaignOperation({
                    operation: "createCampaign",
                    input: {
                      requestId: CliMutationRequestId.make(crypto.randomUUID()),
                      campaign: {
                        title,
                        purpose: "operational",
                        templateKey: "workspace",
                        audienceId,
                        content: {
                          "cs-CZ": {
                            subject: title,
                            preheader: "",
                            bodyMarkdown: "# Synthetic",
                          },
                        },
                      },
                    },
                  })
                )).data;
                expect(saved?._tag).toBe("Success");
                if (saved?._tag !== "Success")
                  throw new Error("Missing synthetic draft");
                const campaignId = requireCampaignRouteId(saved.output.id);
                const revised = `${title} draft`;
                const rename = (id: string) =>
                  form(() =>
                    runCampaignOperation({
                      operation: "updateCampaign",
                      input: { campaignId: id, title: revised },
                    })
                  );
                expect((yield* rename(campaignId)).data).toMatchObject({
                  _tag: "Success",
                  output: { title: revised },
                });
                const detail = (id: string) =>
                  loadAdminCampaign(requireCampaignRouteId(id));
                const local = yield* loadInstalledPage(website, locale, () =>
                  detail(campaignId)
                );
                expect(local).toMatchObject({
                  title: revised,
                  status: "draft",
                  audienceId,
                });
                const listed = yield* loadInstalledPage(
                  website,
                  locale,
                  () => loadCampaignList(Promise.resolve("once")),
                  "two-on-one-client"
                );
                expect(
                  listed.filter((item) => item.id === campaignId)
                ).toMatchObject([{ title: revised, audienceTitle }]);
                if (foreign) {
                  expect(listed.map((item) => item.id)).not.toContain(foreign);
                  const missing = yield* loadInstalledPage(
                    website,
                    locale,
                    async () =>
                      detail(foreign).then(
                        () => false,
                        (cause: unknown) => {
                          if (!(cause instanceof Navigation)) throw cause;
                          return true;
                        }
                      )
                  );
                  expect(missing).toBe(true);
                  expect((yield* rename(foreign)).data).toMatchObject({
                    _tag: "Failure",
                    category: "OperationNotFound",
                  });
                }
                const expected = yield* records(active);
                expect(expected[0]).toHaveLength(before[0].length + 1);
                expect(expected[1]).toHaveLength(before[1].length + 1);
                expect(expected[1]).toContainEqual({
                  id: campaignId,
                  title: revised,
                  status: "draft",
                  audienceId,
                });
                for (const operation of [
                  "dryRunAutomation",
                  "retryCampaign",
                ] as const) {
                  const refusal = yield* form(() =>
                    runCampaignOperation({ operation, input: { campaignId } })
                  );
                  expect(refusal.data).toMatchObject({
                    _tag: "Failure",
                    category: "OperationUnavailable",
                    code: "preview-operation-unavailable",
                  });
                }
                yield* active
                  .delete(accountRoleGrants)
                  .where(eq(accountRoleGrants.accountId, actor.accountId));
                yield* deny(website, 2, audienceId);
                expect(
                  (yield* form(() =>
                    runCampaignOperation({
                      operation: "dryRunAutomation",
                      input: { campaignId },
                    })
                  )).data
                ).toMatchObject({
                  _tag: "Failure",
                  category: "OperationUnauthorized",
                });
                expect((yield* rename(campaignId)).data).toMatchObject({
                  _tag: "Failure",
                  category: "OperationUnauthorized",
                });
                expect(yield* records(active)).toEqual(expected);
                expect(yield* records(other)).toEqual(untouched);
                expect(yield* outbox(active)).toEqual(initialOutgoing);
                expect(yield* outbox(other)).toEqual(otherOutgoing);
                return campaignId;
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
