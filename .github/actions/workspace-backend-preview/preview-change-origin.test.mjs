// Callback origin digests in both preview change forms. Every value is a
// stub; nothing reaches a real bucket or the network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { encode, sha, world } from "./drain-receipt.test-utils.mjs";
import {
  previewChangeKey,
  readPreviewChange,
  unusedPreviewChange,
  writePreviewChange,
} from "./preview-change-journal.mjs";
import {
  callbackOriginDigest,
  changeFor,
  incomingFor,
  incomingHead,
  outgoingHead,
  successiveChangeFor,
} from "./preview-change-journal.test-utils.mjs";

const desired = incomingFor();
const key = previewChangeKey(desired.environment_id, incomingHead);
const forms = { first: changeFor(desired), successive: successiveChangeFor(desired) };

const write = (w, entry, overrides = {}) =>
  writePreviewChange({ desired, accessToken: "stub-access-token", request: w.request, entry, authorize: () => true, ...overrides });
const read = (w, overrides = {}) =>
  readPreviewChange({ desired, accessToken: "stub-access-token", request: w.request, ...overrides });

/** `entry` without either callback origin digest. */
const withoutOrigins = ({ previous_callback_origin_digest: _outgoing, callback_origin_digest: _incoming, ...rest }) => rest;

/** `entry` with its fields in `order`, values unchanged. */
const ordered = (entry, order) => Object.fromEntries(order.map((field) => [field, entry[field]]));

/** `entry`'s field names with `field` moved to just after `after`. */
const movedAfter = (entry, field, after) =>
  Object.keys(entry).filter((name) => name !== field).flatMap((name) => (name === after ? [name, field] : [name]));

for (const [form, entry] of Object.entries(forms)) {
  describe(`the ${form} change form`, () => {
    test("records both callback origin digests directly after the outgoing image digest", async () => {
      const w = world();
      assert.equal((await write(w, entry)).state, "created");
      const stored = JSON.parse(new TextDecoder().decode(w.uploads()[0].bytes));
      const fields = Object.keys(stored);
      const image = fields.indexOf("previous_image_digest");
      assert.deepEqual(fields.slice(image + 1, image + 3), ["previous_callback_origin_digest", "callback_origin_digest"]);
      assert.equal(stored.previous_callback_origin_digest, callbackOriginDigest("42", outgoingHead));
      assert.equal(stored.callback_origin_digest, callbackOriginDigest("42", incomingHead));
      assert.match(stored.callback_origin_digest, /^[0-9a-f]{64}$/);
      assert.ok(!new TextDecoder().decode(w.uploads()[0].bytes).includes("preview.invalid"));
      assert.deepEqual((await read(w)).entry, entry);
    });

    const retired = form === "first" ? "workspace-preview-change/v1" : "workspace-preview-change/v2";
    const malformed = {
      "the retired shape": { ...withoutOrigins(entry), schema: retired },
      "the retired schema with callback origins": { ...entry, schema: retired },
      "the current schema without callback origins": withoutOrigins(entry),
      "only the outgoing callback origin": (({ callback_origin_digest: _incoming, ...rest }) => rest)(entry),
      "only the incoming callback origin": (({ previous_callback_origin_digest: _outgoing, ...rest }) => rest)(entry),
      "swapped callback origin fields": ordered(entry,
        movedAfter(entry, "previous_callback_origin_digest", "callback_origin_digest")),
      "callback origins after the writer": ordered(entry,
        movedAfter(entry, "callback_origin_digest", "writer_endpoint")),
      "equal callback origins": { ...entry, callback_origin_digest: entry.previous_callback_origin_digest },
      "a raw incoming origin": { ...entry, callback_origin_digest: "https://wp-42-bbbbbbbbbbbbbbbb.preview.invalid" },
      "a raw outgoing origin": { ...entry, previous_callback_origin_digest: "https://wp-42-aaaaaaaaaaaaaaaa.preview.invalid" },
      "an uppercase incoming digest": { ...entry, callback_origin_digest: entry.callback_origin_digest.toUpperCase() },
      "a prefixed outgoing digest": { ...entry, previous_callback_origin_digest: `sha256:${entry.previous_callback_origin_digest}` },
      "a numeric incoming digest": { ...entry, callback_origin_digest: 1 },
    };

    for (const [name, bad] of Object.entries(malformed)) {
      test(`refuses to write ${name} without a request`, async () => {
        const w = world();
        assert.deepEqual(await write(w, bad), { state: "refused", reason: "invalid-input" });
        assert.equal(w.calls.length, 0);
      });

      test(`never reads ${name}, which still blocks a write at its head`, async () => {
        const w = world();
        w.write(key, encode(bad));
        assert.equal(await read(w), undefined);
        assert.equal(await unusedPreviewChange({ desired, accessToken: "stub-access-token", request: w.request }), false);
        assert.deepEqual(await write(w, entry), { state: "refused", reason: "history-present" });
        assert.equal(w.uploads().length, 0);
      });
    }

    test("a same-head sibling cannot substitute either callback origin", async () => {
      const w = world();
      assert.equal((await write(w, entry)).state, "created");
      for (const sibling of [
        { ...entry, callback_origin_digest: callbackOriginDigest("42", sha("e")) },
        { ...entry, previous_callback_origin_digest: callbackOriginDigest("42", sha("e")) },
        { ...entry, previous_callback_origin_digest: entry.callback_origin_digest,
          callback_origin_digest: entry.previous_callback_origin_digest },
      ]) {
        assert.deepEqual(await write(w, sibling), { state: "refused", reason: "history-present" });
      }
      assert.equal(w.uploads().length, 1);
      assert.deepEqual((await read(w)).entry, entry);
    });
  });
}
