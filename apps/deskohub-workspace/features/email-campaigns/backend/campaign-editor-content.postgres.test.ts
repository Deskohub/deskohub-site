import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import {
  type CampaignOperationName,
  type CampaignOperations as CampaignOperationRegistry,
  CliMutationRequestId,
  type OperationInput,
  type OperationOutput,
} from "@deskohub/workspace-admin-api";
import { calendarExpressionPhrasingLayer } from "@deskohub/workspace-backend/features/email-campaigns/backend/calendar-expression-phrasing";
import { writtenEmailDocument } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-published-email";
import { CampaignTextMove } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-text-move.service";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type { CampaignPurpose } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { Effect, Layer } from "effect";
import type { AdministratorAccountActor } from "@/features/administrators/account-role";
import { WebsiteFeatureFlagSources } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { richCampaignBodies } from "../body/campaign-body-document.test-utils";
import { markdownCampaignBody } from "../body/campaign-content-codec.test-utils";
import {
  campaignContentFixture,
  publishEmailVersion,
  seedAutomatedCampaign,
  seedAutomation,
  seedAutomationVersion,
  seedCampaignSend,
} from "./email-campaigns.test-utils";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "campaign_editor_content"
);
afterAll(() => testDatabase?.close());

if (testDatabase) {
  const databaseProvider = () => ({
    workspaceDatabaseLayer: testDatabase.layer,
  });
  mock.module("@deskohub/workspace-backend/db/auth-database-pool", () => ({
    openAuthDatabasePool: () => ({}),
  }));
  mock.module(
    "@deskohub/workspace-backend/db/database-provider",
    databaseProvider
  );
}

type Registry = CampaignOperationRegistry;

let administrator: AdministratorAccountActor;

/** Runs one operation through the port as the seeded administrator. */
const invoke = async <Name extends CampaignOperationName>(
  name: Name,
  input: OperationInput<Registry[Name]>
): Promise<OperationOutput<Registry[Name]>> => {
  const { CampaignOperations } = await import("./campaign-operations.service");
  const { OperationRequestLedger } = await import(
    "./operation-request-ledger.service"
  );
  const { CurrentAdministrator } = await import(
    "@/features/administrators/backend/current-administrator"
  );
  return CampaignOperations.pipe(
    Effect.flatMap((operations) => operations.invoke(name, input)),
    Effect.provideService(CurrentAdministrator, administrator),
    Effect.provide(OperationRequestLedger.unscoped),
    Effect.provide(
      CampaignOperations.Live.pipe(
        Layer.provide(calendarExpressionPhrasingLayer),
        Layer.provide(Layer.mock(AdvisoryAvailabilityInventory, {})),
        Layer.provide(Layer.mock(QueuePublisher, {})),
        Layer.provide(WebsiteFeatureFlagSources)
      )
    ),
    Effect.runPromise
  );
};

/** The port's refusal code for an operation that should fail. */
const refusal = async <Name extends CampaignOperationName>(
  name: Name,
  input: OperationInput<Registry[Name]>
) =>
  invoke(name, input).then(
    () => undefined,
    (error: { readonly code?: string }) => error.code
  );

const czech = {
  subject: "Podzimní novinky",
  preheader: "Co je nového",
  bodyDocument: richCampaignBodies["cs-CZ"],
};
const english = {
  subject: "Autumn news",
  preheader: "What's new",
  bodyDocument: richCampaignBodies["en-US"],
};

const createDraft = () =>
  invoke("createCampaign", {
    requestId: CliMutationRequestId.make(crypto.randomUUID()),
    campaign: {
      title: "Autumn news",
      purpose: "marketing",
      templateKey: "workspace",
      audienceId: null,
      content: { "cs-CZ": czech, "en-US": english },
    },
  });

/** Moves every campaign's own text to the library, as a release does. */
const moveTextsToLibrary = async () => {
  if (!testDatabase) return;
  await Effect.runPromise(
    Effect.flatMap(CampaignTextMove, ({ run }) => run).pipe(
      Effect.provide(
        CampaignTextMove.Default.pipe(Layer.provide(testDatabase.layer))
      )
    )
  );
};

describe.skipIf(!testDatabase)("campaign editor content", () => {
  beforeAll(async () => {
    if (!testDatabase) return;
    administrator = await Effect.runPromise(
      workspaceFixtures(testDatabase.db).account("editor", {
        roles: ["administrator"],
      })
    );
  });

  test("reads back the documents a new campaign was created with", async () => {
    const { id } = await createDraft();
    const saved = await invoke("getCampaignEditorContent", { campaignId: id });
    expect(saved.content).toEqual({ "cs-CZ": czech, "en-US": english });
    expect([...saved.locales].sort()).toEqual(["cs-CZ", "en-US"]);
  });

  test("keeps every node Markdown would re-read differently", async () => {
    const { id } = await createDraft();
    const { content } = await invoke("getCampaign", { campaignId: id });
    const markdown = content["cs-CZ"]?.bodyMarkdown ?? "";
    const reread = await markdownCampaignBody(markdown);
    expect(reread).not.toEqual(richCampaignBodies["cs-CZ"]);
    const saved = await invoke("getCampaignEditorContent", { campaignId: id });
    expect(saved.content["cs-CZ"]?.bodyDocument).toEqual(
      richCampaignBodies["cs-CZ"]
    );
  });

  test("writes an edited document as given and leaves the other locale alone", async () => {
    const { id } = await createDraft();
    const edited = {
      ...richCampaignBodies["en-US"],
      doc: {
        ...richCampaignBodies["en-US"].doc,
        content: [...(richCampaignBodies["en-US"].doc.content ?? []).slice(1)],
      },
    };
    await invoke("updateCampaign", {
      campaignId: id,
      content: { "en-US": { bodyDocument: edited } },
    });
    const saved = await invoke("getCampaignEditorContent", { campaignId: id });
    expect(saved.content).toEqual({
      "cs-CZ": czech,
      "en-US": { ...english, bodyDocument: edited },
    });
  });

  test("keeps a chosen image width through save and editor readback", async () => {
    const { id } = await createDraft();
    const bodyDocument = {
      formatVersion: 1 as const,
      doc: {
        type: "doc",
        content: [
          {
            type: "image",
            attrs: {
              src: "https://res.cloudinary.com/cloud/image/upload/v1/email-campaigns/preview/synthetic.png",
              width: 180,
              height: null,
              align: "center",
              alt: "Synthetic QR",
            },
          },
        ],
      },
    };
    await invoke("updateCampaign", {
      campaignId: id,
      content: { "en-US": { bodyDocument } },
    });
    const saved = await invoke("getCampaignEditorContent", { campaignId: id });
    expect(saved.content["en-US"]?.bodyDocument).toEqual(bodyDocument);
    expect(saved.content["cs-CZ"]).toEqual(czech);
  });

  test("a client still reads and edits the text of a campaign moved to the library", async () => {
    const { id } = await createDraft();
    const before = await invoke("getCampaign", { campaignId: id });
    await moveTextsToLibrary();
    const { emailId, ...moved } = await invoke("getCampaign", {
      campaignId: id,
    });
    expect(emailId).toBeDefined();
    expect(moved).toEqual(before);

    const edited = await invoke("updateCampaign", {
      campaignId: id,
      content: { "en-US": { bodyMarkdown: "Plain **news**" } },
    });
    expect(edited.content["cs-CZ"]).toEqual(before.content["cs-CZ"]);
    expect(edited.content["en-US"]?.bodyMarkdown).toBe("Plain **news**");
  });

  test("the editor reads the same documents once a campaign is moved to the library", async () => {
    const { id } = await createDraft();
    const before = await invoke("getCampaignEditorContent", { campaignId: id });
    await moveTextsToLibrary();
    const { emailId, ...moved } = await invoke("getCampaignEditorContent", {
      campaignId: id,
    });
    expect(emailId).toBeDefined();
    expect(moved).toEqual(before);
  });

  test("each automation version keeps its own text once moved to the library", async () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const campaignId = await seedAutomatedCampaign(db, {
      purpose: "marketing",
    });
    const flow = {
      trigger: { _tag: "ReservationBooked" },
      steps: [{ _tag: "Send", id: "send" }],
    };
    const version = (versionNumber: number, text: string) =>
      seedAutomationVersion(db, {
        campaignId,
        purpose: "marketing",
        versionNumber,
        text,
        flow,
      });
    await version(1, "První verze");
    const activeVersionId = await version(2, "Druhá verze");
    await seedAutomation(db, { campaignId, activeVersionId });

    const versions = () =>
      Promise.all(
        [1, 2].map((versionNumber) =>
          invoke("getAutomationVersion", { campaignId, versionNumber })
        )
      );
    const before = await versions();
    expect(before[0]?.content).not.toEqual(before[1]?.content);
    await moveTextsToLibrary();
    expect(await versions()).toEqual(before);
  });

  test("still takes a Markdown body next to document ones", async () => {
    const { id } = await createDraft();
    await invoke("updateCampaign", {
      campaignId: id,
      content: { "en-US": { bodyMarkdown: "Plain **news**" } },
    });
    const saved = await invoke("getCampaignEditorContent", { campaignId: id });
    expect(saved.content["cs-CZ"]).toEqual(czech);
    expect(saved.content["en-US"]?.bodyDocument).toEqual(
      await markdownCampaignBody("Plain **news**")
    );
  });

  test("refuses a body given both as Markdown and as a document", async () => {
    const { id } = await createDraft();
    expect(
      await refusal("updateCampaign", {
        campaignId: id,
        content: {
          "en-US": { bodyMarkdown: "Hi", bodyDocument: english.bodyDocument },
        },
      })
    ).toBe("input-invalid");
  });

  test("refuses a document with an unknown format version", async () => {
    const { id } = await createDraft();
    const { access } = await mockAdministrationActionRequest({
      administrator: "campaign-editor-content",
    });
    access.actAs(administrator);
    const { campaignOperationAction } = await import(
      "../admin/campaign-operation-action.server"
    );
    const result = await campaignOperationAction({
      operation: "updateCampaign",
      input: {
        campaignId: id,
        content: {
          "en-US": {
            bodyDocument: { ...english.bodyDocument, formatVersion: 2 },
          },
        },
      },
    });
    expect(result?.data).toMatchObject({
      _tag: "Failure",
      code: "input-invalid",
    });
    const saved = await invoke("getCampaignEditorContent", { campaignId: id });
    expect(saved.content["en-US"]).toEqual(english);
  });

  test("refuses a document the content rules reject", async () => {
    const { id } = await createDraft();
    expect(
      await refusal("updateCampaign", {
        campaignId: id,
        content: {
          "en-US": {
            bodyDocument: {
              formatVersion: 1,
              doc: {
                type: "doc",
                content: [
                  { type: "ctaButton", attrs: { label: "", href: "" } },
                ],
              },
            },
          },
        },
      })
    ).toBe("content-document-invalid");
  });

  test("previews an unfinished document body without saving it", async () => {
    const preview = await invoke("previewCampaignTemplate", {
      templateKey: "workspace",
      preview: {
        _tag: "UnfinishedContent",
        purpose: "marketing",
        locale: "en-US",
        content: {
          subject: "Draft",
          preheader: "",
          bodyDocument: {
            formatVersion: 1,
            doc: {
              type: "doc",
              content: [{ type: "ctaButton", attrs: { label: "", href: "" } }],
            },
          },
        },
      },
    });
    expect(preview.subject).toBe("Draft");
  });
});

const requestId = () => CliMutationRequestId.make(crypto.randomUUID());

/** An automation whose versions 1 and 2 differ from each other. */
const seedActivated = async (
  status: "active" | "paused",
  { edited }: { readonly edited: boolean }
) => {
  if (!testDatabase) throw new Error("no database");
  const { db } = testDatabase;
  const campaignId = await seedAutomatedCampaign(db, {
    purpose: "marketing",
    status,
  });
  const version = (versionNumber: number, text: string) =>
    seedAutomationVersion(db, {
      campaignId,
      purpose: "marketing",
      versionNumber,
      text,
      flow: {
        trigger: { _tag: "ReservationBooked" },
        steps: [{ _tag: "Send", id: "send" }],
      },
    });
  await version(1, "První verze");
  const activeVersionId = await version(
    2,
    // The working copy `seedAutomatedCampaign` stores.
    edited ? "Druhá verze" : "Rozpracovaný koncept"
  );
  await seedAutomation(db, { campaignId, activeVersionId });
  return campaignId;
};

const archived = async (campaignId: CampaignId) => {
  await invoke("archiveAutomation", { campaignId });
  return campaignId;
};

const createAutomation = async () => {
  const { id } = await invoke("createCampaign", {
    requestId: requestId(),
    campaign: {
      title: "Synthetic automation",
      delivery: "automated",
      purpose: "marketing",
      templateKey: "workspace",
      audienceId: null,
      content: { "cs-CZ": czech, "en-US": english },
    },
  });
  return id;
};

const seedSend = async (status: "sending" | "sent" | "failed") => {
  if (!testDatabase) throw new Error("no database");
  const { campaignId } = await seedCampaignSend(testDatabase.db, {
    purpose: "operational",
    status,
    recipients: [
      { dotyposCustomerId: DotyposCustomerIdSchema.make(`${status}-customer`) },
    ],
  });
  return campaignId;
};

/** Every state a campaign can be in. */
const states = {
  "one-off draft": () => createDraft().then(({ id }) => id),
  "one-off sending": () => seedSend("sending"),
  "one-off sent": () => seedSend("sent"),
  "one-off failed": () => seedSend("failed"),
  "automation draft": createAutomation,
  "active automation": () => seedActivated("active", { edited: false }),
  "active automation, edited since": () =>
    seedActivated("active", { edited: true }),
  "paused automation": () => seedActivated("paused", { edited: false }),
  "paused automation, edited since": () =>
    seedActivated("paused", { edited: true }),
  "archived automation": async () =>
    archived(await seedActivated("active", { edited: false })),
  "archived automation, edited since its activation": async () =>
    archived(await seedActivated("paused", { edited: true })),
  "archived automation, never activated": async () =>
    archived(await createAutomation()),
} satisfies Record<string, () => Promise<CampaignId>>;

/** Everything the port says about a campaign's text, whoever asks. */
const readEverywhere = async (campaignId: CampaignId) => {
  const detail = await invoke("getCampaign", { campaignId });
  const editor = await invoke("getCampaignEditorContent", { campaignId });
  const listed = (await invoke("listCampaigns", {})).find(
    ({ id }) => id === campaignId
  );
  // Only a library email's preview also has the preheader apart.
  const { preheader: _preheader, ...preview } = await invoke(
    "previewCampaignTemplate",
    {
      templateKey: "workspace",
      preview: { _tag: "Campaign", campaignId, locale: "cs-CZ" },
    }
  );
  const texts = {
    detail: detail.content,
    detailLocales: detail.locales,
    editor: editor.content,
    editorLocales: editor.locales,
    listedLocales: listed?.locales,
    preview,
  };
  if (detail.delivery !== "automated") return texts;
  const automation = await invoke("getAutomation", { campaignId });
  const versions = await Promise.all(
    Array.from({ length: automation.versionCount }, (_, index) =>
      invoke("getAutomationVersion", { campaignId, versionNumber: index + 1 })
    )
  );
  return {
    ...texts,
    pendingChanges: automation.pendingChanges,
    activation: automation.activation,
    versions: versions.map(({ content }) => content),
  };
};

/** What a copy made now holds, in every read. */
const readCopy = async (campaignId: CampaignId) => {
  const { id } = await invoke("duplicateCampaign", {
    requestId: requestId(),
    campaignId,
  });
  return readEverywhere(id);
};

describe.skipIf(!testDatabase)("a campaign's text, by its state", () => {
  test.each(Object.entries(states))(
    "%s: every read and a copy say the same once it's moved",
    async (_state, seed) => {
      const campaignId = await seed();
      const before = {
        read: await readEverywhere(campaignId),
        copy: await readCopy(campaignId),
      };
      expect(before.read.detail["cs-CZ"]).toBeDefined();
      const earlierCopy = await invoke("duplicateCampaign", {
        requestId: requestId(),
        campaignId,
      });

      await moveTextsToLibrary();

      expect(
        (await invoke("getCampaign", { campaignId })).emailId
      ).toBeDefined();
      expect(await readEverywhere(campaignId)).toEqual(before.read);
      expect(await readCopy(campaignId)).toEqual(before.copy);
      expect(await readEverywhere(earlierCopy.id)).toEqual(before.copy);
    }
  );

  test.each([
    "one-off sending",
    "one-off sent",
    "one-off failed",
    "archived automation",
    "archived automation, edited since its activation",
    "archived automation, never activated",
  ] as const)(
    "%s: keeps its text when its library email changes later",
    async (state) => {
      if (!testDatabase) return;
      const campaignId = await states[state]();
      await moveTextsToLibrary();
      const before = {
        read: await readEverywhere(campaignId),
        copy: await readCopy(campaignId),
      };
      const { emailId, purpose } = await invoke("getCampaign", { campaignId });
      if (!emailId) throw new Error("the campaign wasn't moved");
      await publishEmailVersion(
        testDatabase.db,
        emailId,
        writtenEmailDocument({
          purpose,
          templateKey: "workspace",
          locales: campaignContentFixture("Pozdější úprava"),
        }),
        99
      );
      expect(await readEverywhere(campaignId)).toEqual(before.read);
      expect(await readCopy(campaignId)).toEqual(before.copy);
    }
  );

  test("an automation archived after its email changed purpose keeps its last own text", async () => {
    if (!testDatabase) return;
    const campaignId = await createAutomation();
    await moveTextsToLibrary();
    const before = await invoke("getCampaign", { campaignId });
    if (!before.emailId) throw new Error("the campaign wasn't moved");
    await publishEmailVersion(
      testDatabase.db,
      before.emailId,
      writtenEmailDocument({
        purpose: "operational",
        templateKey: "workspace",
        locales: campaignContentFixture("Jiný účel"),
      }),
      99
    );
    await archived(campaignId);
    const { content } = await invoke("getCampaign", { campaignId });
    expect(content).toEqual(before.content);
  });

  test("unlinking a moved campaign's email leaves it the text it showed", async () => {
    const { id } = await createDraft();
    const before = await invoke("getCampaign", { campaignId: id });
    await moveTextsToLibrary();
    const unlinked = await invoke("updateCampaign", {
      campaignId: id,
      emailId: null,
    });
    expect(unlinked.emailId).toBeUndefined();
    expect(unlinked.content).toEqual(before.content);

    await moveTextsToLibrary();
    const edited = await invoke("updateCampaign", {
      campaignId: id,
      emailId: null,
      content: { "en-US": { bodyMarkdown: "Plain **news**" } },
    });
    expect(edited.content["cs-CZ"]).toEqual(before.content["cs-CZ"]);
    expect(edited.content["en-US"]?.bodyMarkdown).toBe("Plain **news**");
  });

  /** Republishes the campaign's library email, as an administrator does. */
  const republish = async (
    campaignId: CampaignId,
    {
      purpose,
      text,
    }: { readonly purpose: CampaignPurpose; readonly text: string },
    versionNumber: number
  ) => {
    if (!testDatabase) throw new Error("no database");
    const { emailId } = await invoke("getCampaign", { campaignId });
    if (!emailId) throw new Error("the campaign wasn't moved");
    await publishEmailVersion(
      testDatabase.db,
      emailId,
      writtenEmailDocument({
        purpose,
        templateKey: "workspace",
        locales: campaignContentFixture(text),
      }),
      versionNumber
    );
    return emailId;
  };

  const editable = [
    "one-off draft",
    "automation draft",
    "active automation",
    "paused automation",
  ] as const;

  test.each(editable)(
    "%s: unlinking an email republished with another purpose leaves the last text of its own purpose",
    async (state) => {
      const campaignId = await states[state]();
      await moveTextsToLibrary();
      const { purpose } = await invoke("getCampaign", { campaignId });
      await republish(campaignId, { purpose, text: "Poslední vlastní" }, 98);
      const last = await invoke("getCampaignEditorContent", { campaignId });
      await republish(
        campaignId,
        {
          purpose: purpose === "marketing" ? "operational" : "marketing",
          text: "Jiný účel",
        },
        99
      );

      // The composer starts the campaign's own text from this read.
      const shown = await invoke("getCampaignEditorContent", { campaignId });
      expect(shown.content).toEqual(last.content);
      // Nothing can be sent until the email is replaced.
      expect(shown.locales).toEqual([]);

      const unlinked = await invoke("updateCampaign", {
        campaignId,
        emailId: null,
      });
      expect(unlinked.emailId).toBeUndefined();
      expect(unlinked.purpose).toBe(purpose);
      const kept = await invoke("getCampaignEditorContent", { campaignId });
      expect(kept.content).toEqual(last.content);
      expect(kept.locales).toEqual(last.locales);
    }
  );

  test("a copy of a campaign whose email changed purpose holds the last text of its own purpose", async () => {
    const { id: campaignId } = await createDraft();
    await moveTextsToLibrary();
    const before = await readCopy(campaignId);
    await republish(
      campaignId,
      { purpose: "operational", text: "Jiný účel" },
      99
    );
    expect(await readCopy(campaignId)).toEqual(before);
  });
});
