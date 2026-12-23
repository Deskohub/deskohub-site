import {
  EmailDocumentProblem,
  type EmailDraft,
} from "@deskohub/workspace-admin-api";
import type { Option } from "effect";
import {
  campaignBodyIssues,
  isCampaignBodyEmpty,
} from "../../email-campaigns/body/campaign-body-rules";

/**
 * What keeps the draft's written bodies from publication: one that is empty
 * or breaks the campaign content set, in a language the draft has.
 */
export const writtenBodyProblems = (
  draft: EmailDraft,
  imageCloudName: Option.Option<string>
): readonly EmailDocumentProblem[] =>
  (draft.structure ?? []).flatMap(({ _tag, id, bodies }, index) => {
    if (_tag !== "WrittenBody" || !id) return [];
    return Object.entries(bodies ?? {}).flatMap(
      ([locale, { doc }]): readonly EmailDocumentProblem[] => {
        if (!Object.hasOwn(draft.translations ?? {}, locale)) return [];
        if (isCampaignBodyEmpty(doc))
          return [
            EmailDocumentProblem.TextEmpty({
              locale,
              componentId: id,
              textKey: id,
            }),
          ];
        return campaignBodyIssues(doc, imageCloudName).length > 0
          ? [
              EmailDocumentProblem.ComponentIncomplete({
                index,
                componentId: id,
                field: "bodies",
              }),
            ]
          : [];
      }
    );
  });
