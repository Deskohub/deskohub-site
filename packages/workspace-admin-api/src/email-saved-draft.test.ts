import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { EmailDocumentForPublication } from "./email-publication";
import { SavedEmailDraft } from "./email-saved-draft";
import type { EmailDraft } from "./emails";

type SavedDraft = typeof SavedEmailDraft.Encoded;
type SavedSource = NonNullable<
  NonNullable<SavedDraft["values"]>[number]["source"]
>;
type SavedList = Omit<
  NonNullable<SavedDraft["structure"]>[number],
  "_tag" | "id" | "value"
>;

const read = Schema.decodeUnknownSync(SavedEmailDraft);

const byDate = { path: ["createdAt"], direction: "desc" } as const;
const byCode = { path: ["code"], direction: "asc" } as const;

/** A draft with one list value and one list block that shows it. */
const savedList = (
  settings: Pick<SavedSource, "sort" | "limit">,
  block: SavedList = {}
): SavedDraft => ({
  values: [
    {
      name: "codes",
      source: {
        kind: "customer",
        path: ["profile", "codes"],
        fields: [["code"]],
        ...settings,
      },
    },
  ],
  structure: [{ _tag: "List", id: "list", value: "codes", ...block }],
});
const listOf = ({ structure }: EmailDraft) => structure?.[0];
const sourceOf = ({ values }: EmailDraft) => values?.[0]?.source;

describe("SavedEmailDraft", () => {
  test("moves a value's sort and limit into the list that shows it", () => {
    const draft = read(savedList({ sort: byDate, limit: 5 }));
    expect(listOf(draft)).toEqual({
      _tag: "List",
      id: "list",
      value: "codes",
      sort: byDate,
      limit: 5,
    });
    // A list sorts only by a field its value includes.
    expect(sourceOf(draft)).toEqual({
      kind: "customer",
      path: ["profile", "codes"],
      fields: [["code"], ["createdAt"]],
    });
  });

  test("keeps the list's own sort, and the lower of both limits", () => {
    const draft = read(
      savedList({ sort: byDate, limit: 5 }, { sort: byCode, limit: 9 })
    );
    expect(listOf(draft)).toMatchObject({ sort: byCode, limit: 5 });
    expect(sourceOf(draft)?.fields).toEqual([["code"]]);
    expect(listOf(read(savedList({ limit: 5 }, { limit: 2 })))?.limit).toBe(2);
  });

  test("moves the settings into every list that shows the value", () => {
    const saved = savedList({ limit: 3 });
    const draft = read({
      ...saved,
      structure: [
        { _tag: "List", id: "first", value: "codes" },
        { _tag: "List", id: "second", value: "codes", limit: 1 },
        { _tag: "List", id: "other", value: "others" },
      ],
    });
    expect(draft.structure?.map(({ limit }) => limit)).toEqual([
      3,
      1,
      undefined,
    ]);
  });

  test("leaves a draft without such settings as it is, and reads its own result back", () => {
    const current = savedList({}, { sort: byCode, limit: 2 });
    expect(read(current)).toEqual(current);
    const moved = read(savedList({ sort: byDate, limit: 5 }));
    expect(read(moved)).toEqual(moved);
    expect(read({})).toEqual({});
  });

  test("publishes an older draft with its list settings on the block only", () => {
    const text = [{ _tag: "Text", text: "Codes" }];
    const published = Result.getOrThrow(
      Schema.decodeUnknownResult(EmailDocumentForPublication)({
        ...savedList(
          { sort: byDate, limit: 5 },
          { fields: [{ field: ["code"], labelKey: "code" }] }
        ),
        purpose: "marketing",
        templateKey: "workspace",
        translations: {
          "cs-CZ": { subject: text, preheader: [], texts: { code: text } },
        },
      })
    );
    expect(published.structure[0]).toMatchObject({ sort: byDate, limit: 5 });
    expect(published.values[0]?.source).not.toHaveProperty("sort");
    expect(published.values[0]?.source).not.toHaveProperty("limit");
    expect(published.values[0]).not.toHaveProperty("customerSortShape");
  });
});
