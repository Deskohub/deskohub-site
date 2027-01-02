import {
  AdministrationCampaignAudienceId,
  AdministrationCampaignDelivery,
  type AdministrationCampaignDetailType,
  type AdministrationCampaignEditorContentType,
  AdministrationCampaignId,
  type AdministrationCampaignLocaleType,
  AdministrationCampaignPurpose,
  type AdministrationCampaignRecipientPreviewType,
  AdministrationCampaignRecipientStatus,
  type AdministrationCampaignSendStatusType,
  type AdministrationCampaignSummaryType,
  AdministrationCampaignTemplateKey,
  type AdministrationCampaignUpdateInputType,
  EmailId,
} from "@deskohub/workspace-admin-api";
import { Console, Effect, FileSystem, Option, Path } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
  commandGroup,
  defineDhwOperationBindings,
} from "../cli-operation-bindings";
import {
  confirmationFlag,
  confirmChange,
  InvalidMutationInputError,
  makeMutationRequestId,
  reportCancellation,
  runAuthenticatedCommand,
} from "../command-runtime";
import { campaignAudiencesCommand } from "./campaign-audiences.command";
import {
  campaignBodyFileName,
  campaignLocaleFlag,
  campaignLocaleShortNames,
  localizedFlag,
  makeCampaignContent,
  makeCampaignContentPatch,
  requireText,
} from "./campaign-input";
import { campaignTemplatesCommand } from "./campaign-templates.command";

const campaignIdArgument = Argument.String("campaign-id").pipe(
  Argument.withSchema(AdministrationCampaignId)
);

const localizedContentFlags = {
  subject: localizedFlag("subject", "Email subject"),
  preheader: localizedFlag("preheader", "Inbox preview text"),
  body: localizedFlag("body", "Markdown body file"),
  operationalReason: localizedFlag(
    "operational-reason",
    "Footer reason line of an operational campaign"
  ),
};

const formatCampaignRow = (campaign: AdministrationCampaignSummaryType) =>
  [
    campaign.id,
    campaign.title,
    campaign.purpose,
    campaign.status,
    campaign.locales.join(",") || "No locales",
    campaign.audienceId ?? "No audience",
    campaign.updatedAt,
  ].join("\t");

const reportCampaign = (
  json: boolean,
  verb: string,
  campaign: AdministrationCampaignDetailType
) =>
  Console.log(
    json
      ? JSON.stringify(campaign)
      : `${verb} campaign ${campaign.title} (${campaign.id}).`
  );

const campaignsListCommand = Command.make("list", {}, () =>
  runAuthenticatedCommand((api, accessToken, json) =>
    Effect.gen(function* () {
      const campaigns = yield* api.listCampaigns(accessToken);
      if (json) {
        yield* Console.log(JSON.stringify(campaigns));
        return;
      }
      yield* Console.log(`Campaigns: ${campaigns.length}`);
      for (const campaign of campaigns) {
        yield* Console.log(formatCampaignRow(campaign));
      }
    })
  )
).pipe(Command.withDescription("List email campaigns"));

const campaignsShowCommand = Command.make(
  "show",
  {
    campaignId: campaignIdArgument,
    exportDir: Flag.String("export-dir").pipe(
      Flag.optional,
      Flag.withDescription(
        "Write each locale's Markdown body to cs.md or en.md in this directory"
      )
    ),
  },
  ({ campaignId, exportDir }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const campaign = yield* api.getCampaign(accessToken, campaignId);
        const exportedFiles = yield* Option.match(exportDir, {
          onNone: () => Effect.succeed(Option.none<ExportedBodies>()),
          onSome: (directory) =>
            exportBodies(campaign, directory).pipe(Effect.map(Option.some)),
        });
        if (json) {
          yield* Console.log(
            JSON.stringify(
              Option.match(exportedFiles, {
                onNone: () => campaign,
                onSome: (files) => ({
                  ...campaign,
                  exportedFiles: Object.fromEntries(files),
                }),
              })
            )
          );
          return;
        }
        yield* Console.log(formatCampaignDetail(campaign, exportedFiles));
      })
    )
).pipe(
  Command.withDescription("Show a campaign and export its Markdown bodies")
);

const campaignsContentCommand = Command.make(
  "content",
  { campaignId: campaignIdArgument },
  ({ campaignId }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const content: AdministrationCampaignEditorContentType =
          yield* api.getCampaignEditorContent(accessToken, campaignId);
        yield* Console.log(
          json
            ? JSON.stringify(content)
            : content.locales
                .map((locale) => {
                  const value = content.content[locale];
                  return value === undefined
                    ? `${locale}: no content`
                    : [
                        `${locale} — ${content.title}`,
                        `Subject: ${value.subject}`,
                        `Preheader: ${value.preheader}`,
                        `Operational reason: ${value.operationalReason ?? "None"}`,
                        JSON.stringify(value.bodyDocument, null, 2),
                      ].join("\n");
                })
                .join("\n\n")
        );
      })
    )
).pipe(
  Command.withDescription("Read lossless email editor content for a campaign")
);

type ExportedBodies = ReadonlyMap<AdministrationCampaignLocaleType, string>;

const campaignContentEntries = (campaign: AdministrationCampaignDetailType) =>
  campaign.locales.flatMap((locale) => {
    const content = campaign.content[locale];
    return content === undefined ? [] : [[locale, content] as const];
  });

const exportBodies = (
  campaign: AdministrationCampaignDetailType,
  directory: string
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    const files = new Map<AdministrationCampaignLocaleType, string>();
    for (const [locale, content] of campaignContentEntries(campaign)) {
      const file = path.join(directory, campaignBodyFileName(locale));
      yield* fileSystem.writeFileString(file, content.bodyMarkdown);
      files.set(locale, file);
    }
    return files as ExportedBodies;
  });

const formatCampaignDetail = (
  campaign: AdministrationCampaignDetailType,
  exportedFiles: Option.Option<ExportedBodies>
) =>
  [
    [campaign.id, campaign.title].join("\t"),
    `Purpose\t${campaign.purpose}`,
    `Template\t${campaign.templateKey}`,
    `Status\t${campaign.status}`,
    `Audience\t${campaign.audienceId ?? "None"}`,
    ...(campaign.emailId === undefined
      ? []
      : [`Published email\t${campaign.emailId}`]),
    `Updated\t${campaign.updatedAt}`,
    ...campaignContentEntries(campaign).flatMap(([locale, content]) => [
      "",
      `[${locale}]`,
      `Subject\t${content.subject}`,
      `Preheader\t${content.preheader}`,
      ...(content.operationalReason === undefined
        ? []
        : [`Operational reason\t${content.operationalReason}`]),
      ...Option.match(exportedFiles, {
        onNone: () => ["", content.bodyMarkdown],
        onSome: (files) => [`Body\t${files.get(locale) ?? "Not exported"}`],
      }),
    ]),
  ].join("\n");

const campaignsCreateCommand = Command.make(
  "create",
  {
    title: Flag.String("title").pipe(Flag.withDescription("Campaign title")),
    purpose: Flag.Literals(
      "purpose",
      AdministrationCampaignPurpose.literals
    ).pipe(
      Flag.withDescription(
        "marketing needs consent; operational goes to every recipient"
      )
    ),
    template: Flag.Literals(
      "template",
      AdministrationCampaignTemplateKey.literals
    ).pipe(
      Flag.withDefault("workspace" as const),
      Flag.withDescription("Email template")
    ),
    audience: Flag.String("audience").pipe(
      Flag.withSchema(AdministrationCampaignAudienceId),
      Flag.optional,
      Flag.withDescription("Saved audience ID")
    ),
    delivery: Flag.Literals(
      "delivery",
      AdministrationCampaignDelivery.literals
    ).pipe(
      Flag.optional,
      Flag.withDescription(
        "once sends it once; automated sends it from an automation flow. Default: once"
      )
    ),
    ...localizedContentFlags,
    subject: localizedFlag("subject", "Email subject", 1),
    body: localizedFlag("body", "Markdown body file", 1),
  },
  ({ audience, delivery, template, title, purpose, ...content }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const campaignTitle = yield* requireText("title", title);
        const campaignContent = yield* makeCampaignContent(content);
        const campaign = yield* api.createCampaign(
          accessToken,
          yield* makeMutationRequestId,
          {
            title: campaignTitle,
            purpose,
            templateKey: template,
            ...(Option.isSome(delivery) && { delivery: delivery.value }),
            audienceId: Option.getOrNull(audience),
            content: campaignContent,
          }
        );
        yield* reportCampaign(json, "Created", campaign);
      })
    )
).pipe(Command.withDescription("Create a draft campaign"));

type CampaignUpdateField<
  Key extends keyof AdministrationCampaignUpdateInputType,
> = Option.Option<NonNullable<AdministrationCampaignUpdateInputType[Key]>>;

/** The update request: only the given changes, with a cleared audience or email as null. */
const campaignUpdateInput = ({
  audience,
  clearAudience,
  clearEmail,
  contentPatch,
  email,
  purpose,
  template,
  title,
}: {
  readonly audience: CampaignUpdateField<"audienceId">;
  readonly clearAudience: boolean;
  readonly clearEmail: boolean;
  readonly contentPatch: CampaignUpdateField<"content">;
  readonly email: CampaignUpdateField<"emailId">;
  readonly purpose: CampaignUpdateField<"purpose">;
  readonly template: CampaignUpdateField<"templateKey">;
  readonly title: CampaignUpdateField<"title">;
}): AdministrationCampaignUpdateInputType => ({
  ...(Option.isSome(title) && { title: title.value }),
  ...(Option.isSome(purpose) && { purpose: purpose.value }),
  ...(Option.isSome(template) && { templateKey: template.value }),
  ...(Option.isSome(audience) && { audienceId: audience.value }),
  ...(clearAudience && { audienceId: null }),
  ...(Option.isSome(email) && { emailId: email.value }),
  ...(clearEmail && { emailId: null }),
  ...(Option.isSome(contentPatch) && { content: contentPatch.value }),
});

const campaignsUpdateCommand = Command.make(
  "update",
  {
    campaignId: campaignIdArgument,
    title: Flag.String("title").pipe(
      Flag.optional,
      Flag.withDescription("New campaign title")
    ),
    purpose: Flag.Literals(
      "purpose",
      AdministrationCampaignPurpose.literals
    ).pipe(Flag.optional, Flag.withDescription("New purpose")),
    template: Flag.Literals(
      "template",
      AdministrationCampaignTemplateKey.literals
    ).pipe(Flag.optional, Flag.withDescription("New email template")),
    audience: Flag.String("audience").pipe(
      Flag.withSchema(AdministrationCampaignAudienceId),
      Flag.optional,
      Flag.withDescription("New saved audience ID")
    ),
    clearAudience: Flag.Boolean("clear-audience").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Unassign the audience")
    ),
    email: Flag.String("email").pipe(
      Flag.withSchema(EmailId),
      Flag.optional,
      Flag.withDescription("Published Email Library ID")
    ),
    clearEmail: Flag.Boolean("clear-email").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Detach the published Email Library email")
    ),
    ...localizedContentFlags,
    clearOperationalReason: campaignLocaleFlag("clear-operational-reason").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        `Restore the default footer reason line of a locale: ${campaignLocaleShortNames}`
      )
    ),
    removeLocale: campaignLocaleFlag("remove-locale").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        `Remove a locale's content: ${campaignLocaleShortNames}`
      )
    ),
  },
  ({
    audience,
    campaignId,
    clearAudience,
    clearEmail,
    email,
    purpose,
    template,
    title,
    ...content
  }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        if (clearAudience && Option.isSome(audience)) {
          return yield* new InvalidMutationInputError({
            message: "Pass either --audience or --clear-audience, not both.",
          });
        }
        if (clearEmail && Option.isSome(email)) {
          return yield* new InvalidMutationInputError({
            message: "Pass either --email or --clear-email, not both.",
          });
        }
        const campaignTitle = yield* Effect.transposeOption(
          Option.map(title, (value) => requireText("title", value))
        );
        const contentPatch = yield* makeCampaignContentPatch(content);
        const update = campaignUpdateInput({
          audience,
          clearAudience,
          clearEmail,
          contentPatch,
          email,
          purpose,
          template,
          title: campaignTitle,
        });
        if (Object.keys(update).length === 0) {
          return yield* new InvalidMutationInputError({
            message:
              "Nothing to update. Pass at least one change, such as --title or --subject.",
          });
        }
        const campaign = yield* api.updateCampaign(
          accessToken,
          campaignId,
          update
        );
        yield* reportCampaign(json, "Updated", campaign);
      })
    )
).pipe(Command.withDescription("Change a draft campaign"));

const campaignsDuplicateCommand = Command.make(
  "duplicate",
  { campaignId: campaignIdArgument },
  ({ campaignId }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const campaign = yield* api.duplicateCampaign(
          accessToken,
          yield* makeMutationRequestId,
          campaignId
        );
        yield* reportCampaign(json, "Created draft", campaign);
      })
    )
).pipe(Command.withDescription("Copy a campaign into a new draft"));

const campaignsDeleteCommand = Command.make(
  "delete",
  { campaignId: campaignIdArgument, yes: confirmationFlag },
  ({ campaignId, yes }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const confirmed = yield* confirmChange(
          "campaigns.deleteCampaign",
          yes,
          json,
          `Delete campaign ${campaignId}? This cannot be undone.`
        );
        if (!confirmed) {
          yield* reportCancellation(json);
          return;
        }
        const result = yield* api.deleteCampaign(accessToken, campaignId);
        yield* Console.log(
          json ? JSON.stringify(result) : `Deleted campaign ${result.id}.`
        );
      })
    )
).pipe(Command.withDescription("Delete a draft campaign"));

const campaignsRecipientsCommand = Command.make(
  "recipients",
  { campaignId: campaignIdArgument },
  ({ campaignId }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const preview = yield* api.previewCampaignRecipients(
          accessToken,
          campaignId
        );
        yield* Console.log(
          json ? JSON.stringify(preview) : formatRecipientPreview(preview)
        );
      })
    )
).pipe(
  Command.withDescription("Preview who the campaign's audience reaches now")
);

const formatRecipientPreview = (
  preview: AdministrationCampaignRecipientPreviewType
) =>
  [
    ...(preview.campaignTitle === null
      ? []
      : [
          `Campaign: ${preview.campaignTitle}${
            preview.campaignPurpose === null
              ? ""
              : ` (${preview.campaignPurpose})`
          }`,
        ]),
    ...(preview.audienceTitle === null
      ? []
      : [`Audience: ${preview.audienceTitle}`]),
    ...(preview.locales.length === 0
      ? []
      : [`Languages: ${preview.locales.join(", ")}`]),
    `Recipients: ${preview.totalRecipients ?? preview.recipients.length}`,
    ...preview.recipients.map((recipient) =>
      [recipient.customerId, recipient.locale, recipient.email].join("\t")
    ),
    `Exclusions: ${preview.exclusions.length}`,
    ...preview.exclusions.map((exclusion) =>
      [exclusion.customerId, exclusion.reason].join("\t")
    ),
    `Shared emails: ${preview.duplicates.length}`,
    ...preview.duplicates.map((duplicate) =>
      [
        duplicate.email,
        `mails ${duplicate.recipientCustomerId}`,
        `skips ${duplicate.duplicateCustomerIds.join(",")}`,
      ].join("\t")
    ),
    ...(preview.previewToken === null
      ? []
      : [`Preview token: ${preview.previewToken}`]),
  ].join("\n");

const campaignsSettingsCommand = Command.make("settings", {}, () =>
  runAuthenticatedCommand((api, accessToken, json) =>
    Effect.gen(function* () {
      const settings = yield* api.getCampaignSettings(accessToken);
      yield* Console.log(
        json
          ? JSON.stringify(settings)
          : `Test-send inbox: ${settings.testSendInbox ?? "not configured"}`
      );
    })
  )
).pipe(
  Command.withDescription("Show the inbox every campaign test send reaches")
);

const campaignsTestSendCommand = Command.make(
  "test-send",
  {
    campaignId: campaignIdArgument,
    to: Flag.String("to").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Extra test recipient email; the admin inbox always gets one; repeat for more"
      )
    ),
  },
  ({ campaignId, to }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const recipients = yield* Effect.forEach(to, (recipient) =>
          requireText("to", recipient)
        );
        const result = yield* api.testSendCampaign(accessToken, campaignId, {
          recipients,
        });
        if (json) {
          yield* Console.log(JSON.stringify(result));
          return;
        }
        yield* Console.log(
          [
            `Sent test emails in ${result.locales.join(", ")} to ${result.recipients.join(", ")}.`,
            `Their confirmation code expires at ${result.codeExpiresAt}.`,
            `Send the campaign with: dhw campaigns send ${campaignId} --code <code>`,
          ].join("\n")
        );
      })
    )
).pipe(
  Command.withDescription(
    "Email a test copy per locale with the code that confirms the real send"
  )
);

const campaignsSendCommand = Command.make(
  "send",
  {
    campaignId: campaignIdArgument,
    code: Flag.String("code").pipe(
      Flag.withDescription("Confirmation code from the latest test email")
    ),
    previewToken: Flag.String("preview-token").pipe(
      Flag.optional,
      Flag.withDescription(
        "Opaque token from dhw campaigns recipients to verify recipients have not changed before sending. With --yes and no --preview-token, recipient changes are not compared."
      )
    ),
    yes: confirmationFlag,
  },
  ({ campaignId, code, previewToken, yes }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const confirmationCode = yield* requireText("code", code);
        const suppliedPreviewToken = Option.isSome(previewToken)
          ? yield* requireText("preview-token", previewToken.value)
          : undefined;
        let confirmedPreviewToken = suppliedPreviewToken;
        if (!yes) {
          const preview = yield* api.previewCampaignRecipients(
            accessToken,
            campaignId
          );
          const count = preview.totalRecipients ?? preview.recipients.length;
          if (
            suppliedPreviewToken !== undefined &&
            preview.previewToken !== null &&
            suppliedPreviewToken !== preview.previewToken
          ) {
            return yield* new InvalidMutationInputError({
              message: `The supplied --preview-token does not match the current recipient preview (${count} ${count === 1 ? "recipient" : "recipients"}). Re-run without --preview-token to confirm the current preview, or pass the fresh token from dhw campaigns recipients ${campaignId}.`,
            });
          }
          // Fall back to separate reads only when talking to an older server
          // whose recipient preview predates campaignTitle/campaignPurpose.
          const legacyCampaign =
            preview.campaignTitle === null || preview.campaignPurpose === null
              ? yield* api.getCampaign(accessToken, campaignId)
              : null;
          const campaignTitle =
            preview.campaignTitle ?? legacyCampaign?.title ?? campaignId;
          const campaignPurpose =
            preview.campaignPurpose ?? legacyCampaign?.purpose ?? "marketing";
          if (count === 0) {
            return yield* new InvalidMutationInputError({
              message: `Campaign "${campaignTitle}" (${campaignId}) reaches 0 recipients right now, so nothing can be sent.`,
            });
          }
          const audienceTitle =
            preview.audienceTitle ??
            (legacyCampaign?.audienceId
              ? (yield* api.getCampaignAudience(
                  accessToken,
                  legacyCampaign.audienceId
                )).title
              : null);
          const locales =
            preview.locales.length > 0
              ? preview.locales
              : (legacyCampaign?.locales ?? []);
          const confirmed = yield* confirmChange(
            "campaigns.sendCampaign",
            yes,
            json,
            `Send ${campaignPurpose} campaign "${campaignTitle}" (${campaignId}) to ${count} ${count === 1 ? "recipient" : "recipients"} (audience: ${audienceTitle ?? "None"}, languages: ${locales.join(", ") || "None"})? This cannot be undone.`
          );
          if (!confirmed) {
            yield* reportCancellation(json);
            return;
          }
          confirmedPreviewToken = preview.previewToken ?? suppliedPreviewToken;
        }
        const result = yield* api.sendCampaign(accessToken, campaignId, {
          confirmationCode,
          ...(confirmedPreviewToken !== undefined && {
            confirmedPreviewToken,
          }),
        });
        if (json) {
          if (yes && confirmedPreviewToken === undefined) {
            yield* Console.error(
              "Warning: sent with --yes and without --preview-token; recipient changes since preview were not compared."
            );
          }
          yield* Console.log(JSON.stringify(result));
          return;
        }
        yield* Console.log(
          [
            ...(yes && confirmedPreviewToken === undefined
              ? [
                  "Note: sent with --yes and without --preview-token; recipient changes since preview were not compared.",
                ]
              : []),
            `Sending campaign ${campaignId} to ${result.recipientCount} recipients (send ${result.sendId}).`,
            `Follow progress with: dhw campaigns status ${campaignId}`,
          ].join("\n")
        );
      })
    )
).pipe(
  Command.withDescription(
    "Send a campaign to its audience (with --yes and no --preview-token, recipient changes are not compared)"
  )
);

const campaignsRetryCommand = Command.make(
  "retry",
  {
    campaignId: campaignIdArgument,
    includeUnconfirmed: Flag.Boolean("include-unconfirmed").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Also mail unconfirmed recipients, who may already have the email"
      )
    ),
    yes: confirmationFlag,
  },
  ({ campaignId, includeUnconfirmed, yes }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const confirmed = yield* confirmChange(
          "campaigns.retryCampaign",
          yes,
          json,
          includeUnconfirmed
            ? `Retry the undelivered recipients of campaign ${campaignId}, including unconfirmed ones who may already have the email?`
            : `Retry the pending and failed recipients of campaign ${campaignId}?`
        );
        if (!confirmed) {
          yield* reportCancellation(json);
          return;
        }
        const result = yield* api.retryCampaign(accessToken, campaignId, {
          includeUnconfirmed,
        });
        yield* Console.log(
          json
            ? JSON.stringify(result)
            : `Retrying ${result.retriedCount} recipients (send ${result.sendId}).`
        );
      })
    )
).pipe(
  Command.withDescription(
    "Retry a failed campaign's pending and failed recipients"
  )
);

const campaignsStatusCommand = Command.make(
  "status",
  { campaignId: campaignIdArgument },
  ({ campaignId }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const status = yield* api.getCampaignSendStatus(
          accessToken,
          campaignId
        );
        if (json) {
          yield* Console.log(JSON.stringify(status));
          return;
        }
        yield* Console.log(
          status.send === null
            ? `Campaign ${campaignId} has not been sent yet.`
            : formatSendStatus(status.send)
        );
      })
    )
).pipe(Command.withDescription("Show a campaign's delivery status"));

const formatSendStatus = (send: AdministrationCampaignSendStatusType) =>
  [
    [
      `Send ${send.sendId}`,
      `started ${send.createdAt}`,
      send.completedAt === null
        ? "in progress"
        : `completed ${send.completedAt}`,
    ].join("\t"),
    `Audience\t${send.audienceId ?? "None"}`,
    ...AdministrationCampaignRecipientStatus.literals.map(
      (status) => `${status}\t${send.counts[status]}`
    ),
    `Recipients: ${send.recipients.length}`,
    ...send.recipients.map((recipient) =>
      [
        recipient.customerId,
        recipient.locale,
        recipient.skipReason === null
          ? recipient.status
          : `${recipient.status} (${recipient.skipReason})`,
        recipient.statusUpdatedAt,
      ].join("\t")
    ),
  ].join("\n");

const campaignOperationBindings = defineDhwOperationBindings({
  "campaigns.listCampaigns": campaignsListCommand,
  "campaigns.getCampaign": campaignsShowCommand,
  "campaigns.getCampaignEditorContent": campaignsContentCommand,
  "campaigns.createCampaign": campaignsCreateCommand,
  "campaigns.updateCampaign": campaignsUpdateCommand,
  "campaigns.duplicateCampaign": campaignsDuplicateCommand,
  "campaigns.deleteCampaign": campaignsDeleteCommand,
  "campaigns.previewCampaignRecipients": campaignsRecipientsCommand,
  "campaigns.getCampaignSettings": campaignsSettingsCommand,
  "campaigns.testSendCampaign": campaignsTestSendCommand,
  "campaigns.sendCampaign": campaignsSendCommand,
  "campaigns.retryCampaign": campaignsRetryCommand,
  "campaigns.getCampaignSendStatus": campaignsStatusCommand,
});

export const campaignsCommand = commandGroup(
  "campaigns",
  "Manage and send email campaigns",
  campaignOperationBindings,
  campaignAudiencesCommand,
  campaignTemplatesCommand
);
