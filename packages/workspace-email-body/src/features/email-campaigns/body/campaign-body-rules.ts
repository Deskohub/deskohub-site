import { formatError } from "@deskohub/workspace-domain/shared/utils/error-formatting";
import { Data, Option, Predicate, Result } from "effect";
import type {
  CampaignBodyAttributeValue,
  CampaignBodyNode,
} from "./campaign-body-document";
import { campaignBodySchema } from "./campaign-body-extensions";
import {
  isCampaignImageAlignment,
  isCampaignImageWidth,
} from "./campaign-image";
import {
  campaignPassOfferText,
  isCampaignPassOfferProduct,
  isCampaignPassOfferSize,
} from "./campaign-pass-offer";

type IssuePath = ReadonlyArray<PropertyKey>;

/**
 * Why a body breaks the campaign content set. `path` points into the body
 * document: the node, then the attribute or mark at fault.
 */
export type CampaignBodyIssue = Data.TaggedEnum<{
  NotDocument: { readonly path: IssuePath };
  /** The TipTap schema rejects the body; `reason` is its message. */
  StructureInvalid: { readonly path: IssuePath; readonly reason: string };
  LinkHrefInvalid: { readonly path: IssuePath };
  ImageSourceInvalid: { readonly path: IssuePath };
  /** The alignment isn't left, center or right, or the width isn't whole pixels. */
  ImageLayoutInvalid: { readonly path: IssuePath };
  ImageRoundedCornersInvalid: { readonly path: IssuePath };
  ButtonLabelMissing: { readonly path: IssuePath };
  /** Markdown turns carriage returns into line breaks, losing them on export. */
  ButtonLabelLineBreaks: { readonly path: IssuePath };
  ButtonHrefInvalid: { readonly path: IssuePath };
  /** A pass offer names no product a card can show. */
  PassOfferProductInvalid: { readonly path: IssuePath };
  /** The size isn't an Entry pack size, or the card isn't an Entry pack. */
  PassOfferSizeInvalid: { readonly path: IssuePath };
  /**
   * A headline or detail isn't one short line of text, or starts or ends
   * with whitespace, which Markdown would drop.
   */
  PassOfferTextInvalid: { readonly path: IssuePath };
  PassOfferDetailWithoutHeadline: { readonly path: IssuePath };
}>;

export const CampaignBodyIssue = Data.taggedEnum<CampaignBodyIssue>();

/**
 * The issue in English, as the administration API and its CLI report it.
 * Keep the text stable: it reaches API clients verbatim.
 */
export const englishCampaignBodyIssueMessage = (
  issue: CampaignBodyIssue
): string =>
  CampaignBodyIssue.$match(issue, {
    NotDocument: () => 'A body must be a "doc" node.',
    StructureInvalid: ({ reason }) => reason,
    LinkHrefInvalid: () => "A link must use an https: or mailto: URL.",
    ImageSourceInvalid: () =>
      "An image must come from the Deskohub Cloudinary account.",
    ImageLayoutInvalid: () =>
      "An image must align left, center or right, and give its width in whole pixels.",
    ImageRoundedCornersInvalid: () =>
      "An image's rounded corners setting must be true or false.",
    ButtonLabelMissing: () => "A button needs a label.",
    ButtonLabelLineBreaks: () =>
      "A button label must break lines with line feeds only.",
    ButtonHrefInvalid: () => "A button needs an https: or mailto: URL.",
    PassOfferProductInvalid: () =>
      'A pass offer must be "entry-pack" or "unlimited".',
    PassOfferSizeInvalid: () =>
      "Only an Entry pack offer takes a size, and it must be 5 or 10.",
    PassOfferTextInvalid: () =>
      `A pass offer's headline and detail must each be one line of at most ${campaignPassOfferTextMaxLength} characters, without surrounding spaces.`,
    PassOfferDetailWithoutHeadline: () =>
      "A pass offer's detail needs a headline.",
  });

const campaignLinkProtocols: ReadonlySet<string> = new Set([
  "https:",
  "mailto:",
]);

/** Links and buttons may only open `https:` pages or `mailto:` addresses. */
export const isCampaignLinkHref = (
  href: CampaignBodyAttributeValue | undefined
): href is string =>
  Predicate.isString(href) &&
  campaignLinkProtocols.has(URL.parse(href)?.protocol ?? "");

/**
 * Images must be delivered from our own Cloudinary account, `imageCloudName`.
 * Without one configured, no image source qualifies.
 */
export const isCampaignImageSource = (
  source: CampaignBodyAttributeValue | undefined,
  imageCloudName: Option.Option<string>
): source is string => {
  if (!Predicate.isString(source)) return false;
  const url = URL.parse(source);

  return Option.exists(
    imageCloudName,
    (cloudName) =>
      url?.protocol === "https:" &&
      url.hostname === "res.cloudinary.com" &&
      url.pathname.startsWith(`/${cloudName}/image/`)
  );
};

const hasText = (value: CampaignBodyAttributeValue | undefined): boolean =>
  Predicate.isString(value) && value.trim().length > 0;

/** What's wrong with a button's label, if anything. */
export const campaignButtonLabelIssue = (
  label: CampaignBodyAttributeValue | undefined,
  path: IssuePath
): Option.Option<
  Extract<
    CampaignBodyIssue,
    { readonly _tag: "ButtonLabelMissing" | "ButtonLabelLineBreaks" }
  >
> => {
  if (!hasText(label)) {
    return Option.some(CampaignBodyIssue.ButtonLabelMissing({ path }));
  }
  return String(label).includes("\r")
    ? Option.some(CampaignBodyIssue.ButtonLabelLineBreaks({ path }))
    : Option.none();
};

/** Every link mark on the node must open an allowed URL. */
const linkMarkIssues = (
  node: CampaignBodyNode,
  path: IssuePath
): ReadonlyArray<CampaignBodyIssue> =>
  (node.marks ?? []).flatMap((mark, index) =>
    mark.type === "link" && !isCampaignLinkHref(mark.attrs?.href)
      ? [
          CampaignBodyIssue.LinkHrefInvalid({
            path: [...path, "marks", index, "attrs", "href"],
          }),
        ]
      : []
  );

/**
 * An image layout attribute breaks its rule. An unset alignment or width
 * keeps the default: centered, filling the column.
 */
const isImageLayoutInvalid = (
  value: CampaignBodyAttributeValue | undefined,
  isValid: (value: CampaignBodyAttributeValue | undefined) => boolean
): boolean => value !== undefined && value !== null && !isValid(value);

const imageLayoutRules = [
  ["align", isCampaignImageAlignment],
  ["width", isCampaignImageWidth],
] as const;

/** An image must come from our Cloudinary account and keep a valid layout. */
const imageIssues = (
  node: CampaignBodyNode,
  path: IssuePath,
  imageCloudName: Option.Option<string>
): ReadonlyArray<CampaignBodyIssue> => [
  ...(isCampaignImageSource(node.attrs?.src, imageCloudName)
    ? []
    : [
        CampaignBodyIssue.ImageSourceInvalid({
          path: [...path, "attrs", "src"],
        }),
      ]),
  ...imageLayoutRules.flatMap(([attribute, isValid]) =>
    isImageLayoutInvalid(node.attrs?.[attribute], isValid)
      ? [
          CampaignBodyIssue.ImageLayoutInvalid({
            path: [...path, "attrs", attribute],
          }),
        ]
      : []
  ),
  ...(isImageLayoutInvalid(node.attrs?.roundedCorners, Predicate.isBoolean)
    ? [
        CampaignBodyIssue.ImageRoundedCornersInvalid({
          path: [...path, "attrs", "roundedCorners"],
        }),
      ]
    : []),
];

/** A button needs a label and an allowed URL. */
const ctaButtonIssues = (
  node: CampaignBodyNode,
  path: IssuePath
): ReadonlyArray<CampaignBodyIssue> => [
  ...Option.toArray(
    campaignButtonLabelIssue(node.attrs?.label, [...path, "attrs", "label"])
  ),
  ...(isCampaignLinkHref(node.attrs?.href)
    ? []
    : [
        CampaignBodyIssue.ButtonHrefInvalid({
          path: [...path, "attrs", "href"],
        }),
      ]),
];

/** The longest headline or detail line a pass offer card takes. */
export const campaignPassOfferTextMaxLength = 80;

const isPassOfferTextValid = (
  value: CampaignBodyAttributeValue | undefined
): boolean =>
  value === undefined ||
  value === null ||
  (Predicate.isString(value) &&
    value.length <= campaignPassOfferTextMaxLength &&
    !/[\r\n]/.test(value) &&
    value.trim() === value);

/**
 * What's wrong with a pass offer's attributes, if anything: a known product,
 * a size only on an Entry pack, and optional one-line texts, where a detail
 * needs a headline.
 */
export const campaignPassOfferIssues = (
  attrs: Readonly<Record<string, CampaignBodyAttributeValue>> | undefined,
  path: IssuePath
): ReadonlyArray<CampaignBodyIssue> => {
  const attributePath = (name: string) => [...path, "attrs", name];
  const size = attrs?.size;
  const hasSize = size !== undefined && size !== null;
  const texts = (["headline", "detail"] as const).filter(
    (name) => !isPassOfferTextValid(attrs?.[name])
  );
  return [
    ...(isCampaignPassOfferProduct(attrs?.product)
      ? []
      : [
          CampaignBodyIssue.PassOfferProductInvalid({
            path: attributePath("product"),
          }),
        ]),
    ...(hasSize &&
    (attrs?.product !== "entry-pack" || !isCampaignPassOfferSize(size))
      ? [
          CampaignBodyIssue.PassOfferSizeInvalid({
            path: attributePath("size"),
          }),
        ]
      : []),
    ...texts.map((name) =>
      CampaignBodyIssue.PassOfferTextInvalid({ path: attributePath(name) })
    ),
    ...(texts.length === 0 &&
    campaignPassOfferText(attrs?.detail) !== undefined &&
    campaignPassOfferText(attrs?.headline) === undefined
      ? [
          CampaignBodyIssue.PassOfferDetailWithoutHeadline({
            path: attributePath("detail"),
          }),
        ]
      : []),
  ];
};

const nodeIssues = (
  node: CampaignBodyNode,
  path: IssuePath,
  imageCloudName: Option.Option<string>
): ReadonlyArray<CampaignBodyIssue> => [
  ...linkMarkIssues(node, path),
  ...(node.type === "image" ? imageIssues(node, path, imageCloudName) : []),
  ...(node.type === "ctaButton" ? ctaButtonIssues(node, path) : []),
  ...(node.type === "passOffer"
    ? campaignPassOfferIssues(node.attrs, path)
    : []),
  ...(node.content ?? []).flatMap((child, index) =>
    nodeIssues(child, [...path, "content", index], imageCloudName)
  ),
];

/**
 * Checks a body against the TipTap schema of the campaign content set: known
 * nodes and marks, valid nesting. A body that passes can be rendered.
 */
export const campaignBodyStructureIssues = (
  doc: CampaignBodyNode
): ReadonlyArray<CampaignBodyIssue> => {
  if (doc.type !== campaignBodySchema.topNodeType.name) {
    return [CampaignBodyIssue.NotDocument({ path: ["type"] })];
  }

  const schemaIssue = Result.try({
    try: () => campaignBodySchema.nodeFromJSON(doc).check(),
    catch: (error) =>
      CampaignBodyIssue.StructureInvalid({
        path: [],
        reason: formatError(error).message,
      }),
  });

  return Result.isFailure(schemaIssue) ? [schemaIssue.failure] : [];
};

/**
 * Checks a body against the campaign content set: its structure plus the
 * rules the schema can't express, which links, buttons and images must meet.
 * Images must come from the Cloudinary account `imageCloudName`.
 */
export const campaignBodyIssues = (
  doc: CampaignBodyNode,
  imageCloudName: Option.Option<string>
): ReadonlyArray<CampaignBodyIssue> => {
  const structureIssues = campaignBodyStructureIssues(doc);
  return structureIssues.length > 0
    ? structureIssues
    : nodeIssues(doc, [], imageCloudName);
};

const contentNodeTypes: ReadonlySet<string> = new Set([
  "image",
  "ctaButton",
  "passOffer",
  "horizontalRule",
]);

/** What the editor holds for a body nobody has written yet. */
export const emptyCampaignBody: CampaignBodyNode = {
  type: "doc",
  content: [{ type: "paragraph" }],
};

/** The body has no text, image, button, pass offer or rule: nothing to send. */
export const isCampaignBodyEmpty = (node: CampaignBodyNode): boolean =>
  !contentNodeTypes.has(node.type) &&
  (node.text ?? "").trim().length === 0 &&
  (node.content ?? []).every(isCampaignBodyEmpty);
