import { Schema, SchemaGetter } from "effect";
import {
  EmailDraft,
  EmailDraftValueDefinition,
  EmailDraftValueSource,
  emailDraftListSettings,
} from "./emails";

/** A draft whose customer values may still sort and limit their own lists. */
const DraftWithValueListSettings = Schema.Struct({
  ...EmailDraft.fields,
  values: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...EmailDraftValueDefinition.fields,
        source: Schema.optionalKey(
          Schema.Struct({
            ...EmailDraftValueSource.fields,
            ...emailDraftListSettings,
          })
        ),
      })
    )
  ),
});
type SavedDraft = typeof DraftWithValueListSettings.Type;
type SavedSource = NonNullable<
  NonNullable<SavedDraft["values"]>[number]["source"]
>;
type SavedComponent = NonNullable<SavedDraft["structure"]>[number];

/** The block with its value's settings: its own sort wins, and the lower limit. */
const withValueSettings = (
  component: SavedComponent,
  { sort, limit }: Pick<SavedSource, "sort" | "limit">
): SavedComponent => {
  const shownSort = component.sort ?? sort;
  const limits = [component.limit, limit].filter(
    (count) => count !== undefined
  );
  return {
    ...component,
    ...(shownSort && { sort: shownSort }),
    ...(limits.length > 0 && { limit: Math.min(...limits) }),
  };
};

/**
 * The source without list settings. It includes the field a block takes its
 * sort over from, because a list sorts only by a field its value includes.
 */
const withoutListSettings = (
  { sort, limit: _limit, ...source }: SavedSource,
  sortMoves: boolean
): typeof EmailDraftValueSource.Type => {
  const path = sort?.path;
  const { fields } = source;
  if (!sortMoves || !path?.length || !fields) return source;
  const included = fields.some(
    (field) => JSON.stringify(field) === JSON.stringify(path)
  );
  return included ? source : { ...source, fields: [...fields, path] };
};

const withListSettingsOnBlocks = (saved: SavedDraft): EmailDraft => {
  const { values, structure, ...draft } = saved;
  const settings = new Map<string, SavedSource>();
  for (const { name, source } of values ?? [])
    if (name && source && !settings.has(name)) settings.set(name, source);
  const showsUnsorted = (name: string | undefined) =>
    (structure ?? []).some(
      (component) =>
        component._tag === "List" && component.value === name && !component.sort
    );
  return {
    ...draft,
    ...(structure && {
      structure: structure.map((component) => {
        const source =
          component._tag === "List" && component.value
            ? settings.get(component.value)
            : undefined;
        return source ? withValueSettings(component, source) : component;
      }),
    }),
    ...(values && {
      values: values.map(({ source, ...definition }) =>
        source
          ? {
              ...definition,
              source: withoutListSettings(
                source,
                showsUnsorted(definition.name)
              ),
            }
          : definition
      ),
    }),
  };
};

/**
 * Reads a draft from where it was saved or sent. Values used to have a sort
 * and limit beside those of the blocks that show them, so older drafts, and
 * the other half of a release under way, may still hold them; they move to
 * the blocks.
 */
export const SavedEmailDraft = DraftWithValueListSettings.pipe(
  Schema.decodeTo(Schema.toType(EmailDraft), {
    decode: SchemaGetter.transform(withListSettingsOnBlocks),
    encode: SchemaGetter.transform((draft: EmailDraft) => draft),
  })
);
