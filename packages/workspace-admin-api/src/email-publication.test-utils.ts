import {
  type EmailContentLocation,
  EmailDocumentProblem,
} from "./email-publication";

const where = (at: EmailContentLocation): string =>
  [
    at.field === "text" || at.field === "component"
      ? (at.componentId ?? at.field)
      : at.field,
    at.textKey && at.field === "text" ? `text ${at.textKey}` : undefined,
    at.locale,
  ]
    .filter(Boolean)
    .join(", ");

/** The problem in English, so an expected list of problems reads as sentences. */
export const englishEmailDocumentProblem = (
  problem: EmailDocumentProblem
): string =>
  EmailDocumentProblem.$match(problem, {
    PurposeMissing: () => "Purpose is required.",
    TemplateMissing: () => "Template is required.",
    BodyEmpty: () => "Body is empty.",
    ComponentIdDuplicate: ({ componentId }) =>
      `Duplicate component id: ${componentId}.`,
    ComponentIncomplete: ({ index, componentId, field }) =>
      `Component ${componentId ?? `#${index + 1}`} needs ${field}.`,
    DestinationInvalid: ({ componentId, field }) =>
      `${componentId} ${field} must be an https:// or mailto: URL without spaces.`,
    OfferBookingLinkInvalid: ({ componentId }) =>
      `Offer ${componentId} needs a Workspace cowork booking link to prefill a discount code.`,
    ImageSourceInvalid: ({ componentId }) =>
      `Image ${componentId} must be an https:// URL without spaces.`,
    ValueNameDuplicate: ({ name }) => `Duplicate value name: ${name}.`,
    ValueNameInvalid: ({ name }) =>
      `Invalid value name: ${name || "(empty)"}. Use lowercase letters, digits and underscores, starting with a letter.`,
    ValueIncomplete: ({ name, field }) => `Value ${name} needs ${field}.`,
    CustomerSelectionInvalid: ({ name, reason }) =>
      `Invalid customer selection: ${name} (${reason}).`,
    LanguageMissing: ({ locale }) => `Missing language: ${locale}.`,
    SubjectEmpty: ({ locale }) => `Empty subject: ${locale}.`,
    TextMissing: ({ locale, textKey }) => `Missing text ${textKey}: ${locale}.`,
    TextEmpty: ({ locale, textKey }) => `Empty text ${textKey}: ${locale}.`,
    ValueUnknown: ({ name, at }) => `Unknown value ${name} (${where(at)}).`,
    ValueReferenceIncomplete: ({ at }) =>
      `A value reference needs a value (${where(at)}).`,
    ValueReferenceInvalid: ({ name, at }) =>
      `Invalid scalar value ${name} (${where(at)}).`,
    FormattingNotAllowed: ({ at }) =>
      `Formatting and links are not allowed here (${where(at)}).`,
    LinkUnknown: ({ link, at }) => `Unknown link ${link} (${where(at)}).`,
    ComponentValueMismatch: ({ componentId, name, expected }) =>
      `Component ${componentId} requires a ${expected} value: ${name}.`,
    ComponentFieldsRequired: ({ name }) => `Record fields required: ${name}.`,
    ComponentFieldInvalid: ({ name }) => `Unselected component field: ${name}.`,
    ListSortInvalid: ({ name }) => `Unselected list sort field: ${name}.`,
    DocumentInvalid: () => "The email doesn't match the publication schema.",
  });
