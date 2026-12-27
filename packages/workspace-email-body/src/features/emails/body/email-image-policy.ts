import type { EmailDraft } from "@deskohub/workspace-admin-api";
import { Data, type Option, Predicate } from "effect";
import type { CampaignBodyNode } from "../../email-campaigns/body/campaign-body-document";
import { isCampaignImageSource } from "../../email-campaigns/body/campaign-body-rules";
import { isUploadedCampaignImage } from "../../email-campaigns/body/campaign-image-account";

/** One image an email shows, by the component that shows it. */
export type EmailImage = {
  readonly componentId: string;
  readonly source: string;
};

/** The images an email or draft shows, in body order. */
export const emailImages = (draft: EmailDraft): readonly EmailImage[] =>
  (draft.structure ?? []).flatMap(({ _tag, id, src, bodies }) => {
    if (!id) return [];
    const sources =
      _tag === "WrittenBody"
        ? Object.values(bodies ?? {}).flatMap(({ doc }) => bodyImages(doc))
        : [_tag === "Image" ? src : undefined];
    return sources.flatMap((source) =>
      source ? [{ componentId: id, source }] : []
    );
  });

const bodyImages = (node: CampaignBodyNode): readonly string[] => [
  ...(node.type === "image" && Predicate.isString(node.attrs?.src)
    ? [node.attrs.src]
    : []),
  ...(node.content ?? []).flatMap(bodyImages),
];

/**
 * An image publication refuses: not uploaded through the email editor, and
 * not already shown by the email's previous publication.
 */
export class EmailImageNotAllowed extends Data.TaggedError(
  "EmailImageNotAllowed"
)<EmailImage> {}

/**
 * Images publication refuses. Every image must come from the Cloudinary
 * account `imageCloudName`. A new one must also be an untransformed editor
 * upload; one the email's previous publication already showed (`published`)
 * stays, so migrated and older content republishes unchanged. A saved draft
 * is never trusted: anyone who can save a draft could otherwise vouch for an
 * image.
 */
export const disallowedEmailImages = (
  draft: EmailDraft,
  imageCloudName: Option.Option<string>,
  published: ReadonlySet<string>
): readonly EmailImageNotAllowed[] =>
  emailImages(draft).flatMap((image) =>
    isCampaignImageSource(image.source, imageCloudName) &&
    (published.has(image.source) ||
      isUploadedCampaignImage(image.source, imageCloudName))
      ? []
      : [new EmailImageNotAllowed(image)]
  );
