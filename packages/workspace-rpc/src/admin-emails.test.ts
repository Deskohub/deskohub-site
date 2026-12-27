import { expect, test } from "bun:test";
import { EmailValueFormat } from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import { EmailDraftPreviewRequest } from "./admin-emails";

// The contract can't import the admin API's schema, so it lists the formats
// itself. A preview with one it doesn't know never reaches the backend.
test.each(EmailValueFormat.literals)(
  "a preview carries a value formatted as %s",
  (format) => {
    const request = {
      draft: {},
      locale: "cs-CZ",
      values: {
        value: { _tag: "Resolved", value: 1000, formats: { "": format } },
      },
    } as const;
    expect(Schema.decodeUnknownSync(EmailDraftPreviewRequest)(request)).toEqual(
      request
    );
  }
);
