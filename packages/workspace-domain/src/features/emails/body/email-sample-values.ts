import {
  type EmailCustomerField,
  type EmailDocument,
  type EmailValueDefinition,
  type EmailValueFormats,
  EmailValueSnapshot,
  emailCustomerValueFormats,
  requiredEmailValueNames,
  selectedEmailCustomerShape as selectedEmailCustomerFields,
} from "@deskohub/workspace-admin-api";
import { Match, type Schema } from "effect";
import { getWorkspaceDate } from "../../reservation/reservation-date";
import { sampleEmailDiscountValue } from "../values/discount/email-discount-value";
import { sampleEmailTriggerValue } from "./pass-reminder-trigger-values";

const [ResolvedSnapshot, FallbackSnapshot] = EmailValueSnapshot.members;

const sampleText = (
  path: readonly string[],
  { name, formats, now }: Parameters<typeof sampleOfField>[3]
) => {
  const format = formats?.[path.join(".")];
  if (format === "instant") return now.toString();
  if (format === "date") return getWorkspaceDate(now).toString();
  return `[${path.at(-1) ?? name}]`;
};

/** A share samples as a whole percentage; any other number, as a small count. */
const sampleNumber = (
  path: readonly string[],
  { formats }: Parameters<typeof sampleOfField>[3]
) => (formats?.[path.join(".")] === "basis-points" ? 1_000 : 3);

/** How many items a sample list shows when its selection sets no limit. */
const sampleListLength = 2;

/**
 * The customer field a value shows: frozen at publication, or, for a draft
 * not yet published, what today's catalogue selects.
 */
export const emailCustomerValueField = (
  definition: EmailValueDefinition
): EmailCustomerField | undefined =>
  Match.value(definition.source).pipe(
    Match.discriminatorsExhaustive("kind")({
      customer: (source) =>
        definition.customerShape ?? selectedEmailCustomerFields(source),
      discount: () => undefined,
      trigger: () => undefined,
    })
  );

/**
 * A synthetic value of `field`. Strings name their field in brackets, such as
 * `[firstName]`, so a preview never passes for a real customer's data; a
 * date is `now`, for the renderer to word as it does a customer's.
 */
const sampleOfField = (
  field: EmailCustomerField,
  path: readonly string[],
  listLength: number,
  samples: {
    readonly name: string;
    readonly formats: EmailValueFormats | undefined;
    readonly now: Temporal.Instant;
  }
): Schema.Json =>
  Match.value(field).pipe(
    Match.discriminatorsExhaustive("kind")({
      scalar: (scalar) =>
        scalar.choices?.[0] ??
        Match.value(scalar.type).pipe(
          Match.when("string", () => sampleText(path, samples)),
          Match.when("number", () => sampleNumber(path, samples)),
          Match.when("boolean", () => true),
          Match.exhaustive
        ),
      record: (record) =>
        Object.fromEntries(
          Object.entries(record.fields).map(([key, child]) => [
            key,
            sampleOfField(child, [...path, key], sampleListLength, samples),
          ])
        ),
      list: (list) =>
        Array.from({ length: listLength }, () =>
          sampleOfField(list.element, path, sampleListLength, samples)
        ),
      union: (union) =>
        union.alternatives[0] === undefined
          ? null
          : sampleOfField(union.alternatives[0], path, listLength, samples),
      unsupported: () => null,
    })
  );

const omittedFieldsFor = (
  valueName: string,
  omittedFields: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined => {
  if (!omittedFields || omittedFields.size === 0) return undefined;
  const prefix = `${valueName}.`;
  const fields = new Set<string>();
  for (const key of omittedFields) {
    if (key.startsWith(prefix)) fields.add(key.slice(prefix.length));
  }
  return fields.size > 0 ? fields : undefined;
};

const sampleSnapshot = (
  definition: EmailValueDefinition,
  locale: string,
  now: Temporal.Instant,
  omittedFields?: ReadonlySet<string>
): EmailValueSnapshot => {
  const fallback = FallbackSnapshot.make({
    text: definition.fallback?.[locale] ?? `[${definition.name}]`,
  });
  return Match.value(definition.source).pipe(
    Match.discriminatorsExhaustive("kind")({
      discount: (source) =>
        ResolvedSnapshot.make({ value: sampleEmailDiscountValue(source, now) }),
      trigger: (source) =>
        sampleEmailTriggerValue(
          source.trigger,
          locale,
          now,
          omittedFieldsFor(definition.name, omittedFields)
        ),
      customer: (source) => {
        if (omittedFields?.has(definition.name)) return fallback;
        const field = emailCustomerValueField(definition);
        const formats = emailCustomerValueFormats(source);
        return field
          ? ResolvedSnapshot.make({
              value: sampleOfField(
                field,
                [],
                Math.min(source.limit ?? sampleListLength, sampleListLength),
                { name: source.path.at(-1) ?? definition.name, formats, now }
              ),
              ...(formats && { formats }),
            })
          : fallback;
      },
    })
  );
};

/**
 * Synthetic snapshots of the values an email shows, derived from each
 * value's field: bracketed field names for text, the non-redeemable sample
 * discount code. It reads no customer and issues no discount. A value whose
 * field is unknown shows its fallback, or its bracketed name.
 */
export const sampleEmailValues = (
  document: EmailDocument,
  locale: string,
  now: Temporal.Instant,
  options?: { readonly omittedFields?: ReadonlySet<string> }
): Record<string, EmailValueSnapshot> => {
  const required = new Set<string>(requiredEmailValueNames(document));
  return Object.fromEntries(
    document.values
      .filter((definition) => required.has(definition.name))
      .map((definition) => [
        definition.name,
        sampleSnapshot(definition, locale, now, options?.omittedFields),
      ])
  );
};
