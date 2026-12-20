import { expect, test } from "bun:test";

const { publishFixture, attachStatusPublisher } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const { publishPreviewE2EStatus: publish } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { status } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs",
    import.meta.url
  ).href
);
const { evidenceDigest } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs",
    import.meta.url
  ).href
);
const refused = { state: "unknown", reason: "status-unverified" };
const verified = { state: "published", kind: "skipped-none", flows: "none" };
const pending = (id = 901) => status(id, "2026-12-01T10:05:00Z");
const timeout = 120000;

test(
  "another Workspace status cannot resolve an invisible publication, even for a fresh controller",
  async () => {
    const f = await publishFixture();
    let acceptedId = 0;
    f.status.hooks.post = (_: RequestInit, accepted: { id: number }) => {
      acceptedId = accepted.id;
      throw new Error("accepted with lost reply");
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.posts).toHaveLength(1);
    expect(acceptedId).toBe(900);
    f.status.hooks.post = undefined;
    f.status.state.statuses = [pending()];
    f.status.state.nextId = 902;
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.posts).toHaveLength(1);
    const later = attachStatusPublisher(f, {
      ...f.activeController,
      id: f.activeController.id + 1,
    });
    later.status.state.statuses = [pending()];
    later.status.state.nextId = 902;
    expect(await publish(later.writer)).toEqual(refused);
    expect(later.status.posts).toBeEmpty();
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.receipts()).toBeEmpty();
  },
  timeout
);

test(
  "only the call that saw GitHub accept the new status may confirm it",
  async () => {
    const f = await publishFixture("label");
    const {
      status: { hooks, state, posts, intents, receipts },
    } = f;
    hooks.post = (_: RequestInit, created: ReturnType<typeof status>) => {
      state.statuses.unshift(created);
      throw new Error("lost reply after GitHub accepted");
    };
    expect(await publish(f.writer)).toEqual(refused);
    hooks.post = undefined;
    expect(await publish(f.writer)).toEqual(refused);
    expect(receipts()).toBeEmpty();
    state.statuses.unshift(pending());
    state.nextId = 902;
    expect(await publish(f.writer)).toEqual(refused);
    expect(intents()).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(receipts()).toBeEmpty();
  },
  timeout
);

test(
  "confirmed status and prior history remain pinned across a newer GitHub status",
  async () => {
    const f = await publishFixture("label");
    const {
      status: { posts, intents, receipts, state },
      journalStore,
    } = f;
    const before = status(78, "2026-12-01T10:04:00Z");
    before.description = "Waiting for Vercel preview to resolve E2E";
    state.statuses = [before];
    expect(await publish(f.writer)).toEqual(verified);
    expect(receipts()).toHaveLength(1);
    const saved = receipts()[0];
    const receipt = JSON.parse(new TextDecoder().decode(saved.bytes));
    const [created] = state.statuses;
    expect(receipt).toMatchObject({
      schema: "workspace-preview-status-receipt/v1",
      before_digest: f.status.intent().before_digest,
      intent_generation: journalStore.at(
        intents()[0].url.searchParams.get("name")
      ).live.generation,
      intent_digest: evidenceDigest(f.status.intent()),
      status_id: String(created.id),
      status_digest: evidenceDigest({
        id: created.id,
        state: created.state,
        description: created.description,
        target_url: created.target_url,
        created_at: created.created_at,
      }),
    });
    const next = attachStatusPublisher(f, {
      ...f.activeController,
      id: f.activeController.id + 1,
    });
    const waiting = { ...before, id: 901, created_at: "2026-12-01T10:05:00Z" };
    next.status.state.nextId = 902;
    for (const damaged of [
      [waiting],
      [waiting, { ...created, id: 899 }, before],
      [waiting, { ...created, description: "another result" }, before],
      [waiting, { ...created, created_at: "2026-12-01T10:04:59Z" }, before],
      [waiting, { ...created, target_url: before.target_url }, before],
      [waiting, { ...created, state: "failure" }, before],
      [waiting, created],
      [waiting, created, { ...before, id: 68 }],
    ]) {
      next.status.state.statuses = damaged;
      expect(await publish(next.writer)).toEqual(refused);
      expect(next.status.posts).toBeEmpty();
      expect(receipts()).toHaveLength(1);
      expect(intents()).toHaveLength(1);
    }
    next.status.state.statuses = [waiting, created, before];
    expect(await publish(next.writer)).toEqual(verified);
    expect(next.status.posts).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(receipts()).toHaveLength(2);
    expect(intents()).toHaveLength(2);
    expect((await publish(next.writer)).state).toBe("unchanged");
    expect(next.status.posts).toHaveLength(1);
  },
  timeout
);

test(
  "a missing or altered confirmation blocks the next status despite a fresh run and history",
  async () => {
    const f = await publishFixture("label");
    expect(await publish(f.writer)).toEqual(verified);
    expect(f.status.receipts()).toHaveLength(1);
    const row = f.journalStore.at(
      f.status.receipts()[0].url.searchParams.get("name")
    );
    const next = attachStatusPublisher(f, {
      ...f.activeController,
      id: f.activeController.id + 1,
    });
    next.status.state.statuses = [...f.status.state.statuses];
    next.status.state.nextId = 901;
    const saved = row.live;
    row.live = undefined;
    expect(await publish(next.writer)).toEqual(refused);
    row.live = saved;
    row.noncurrent.push({ ...saved, generation: "9182" });
    expect(await publish(next.writer)).toEqual(refused);
    row.noncurrent.pop();
    row.softDeleted.push("988");
    expect(await publish(next.writer)).toEqual(refused);
    row.softDeleted.pop();
    const entry = JSON.parse(new TextDecoder().decode(saved.bytes));
    for (const change of [
      { status_digest: "f".repeat(64) },
      { intent_digest: "b".repeat(64) },
      { intent_generation: "781" },
    ]) {
      row.live = {
        ...saved,
        bytes: new TextEncoder().encode(
          JSON.stringify({ ...entry, ...change })
        ),
      };
      expect(await publish(next.writer)).toEqual(refused);
    }
    expect(next.status.posts).toBeEmpty();
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.receipts()).toHaveLength(1);
  },
  timeout
);

test(
  "no receipt is manufactured on a later call when receipt storage failed after GitHub accepted",
  async () => {
    const f = await publishFixture("label");
    let tried = 0;
    f.status.hooks.beforeReceipt = () => {
      tried++;
      return new Response(null, { status: 503 });
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(tried).toBe(1);
    f.status.hooks.beforeReceipt = undefined;
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.posts).toHaveLength(1);
    expect(f.status.receipts()).toBeEmpty();
  },
  timeout
);

test(
  "a lost receipt reply never causes a second GitHub post or a second confirmation",
  async () => {
    const f = await publishFixture("label");
    f.status.hooks.receipt = () => {
      throw new Error("lost receipt reply");
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.receipts()).toHaveLength(1);
    f.status.hooks.receipt = undefined;
    expect((await publish(f.writer)).state).toBe("unchanged");
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.posts).toHaveLength(1);
    expect(f.status.receipts()).toHaveLength(1);
  },
  timeout
);

test(
  "a concurrent intent under another history digest blocks sending even after this attempt stored its intent",
  async () => {
    const f = await publishFixture("label");
    f.status.hooks.stored = (key: string) => {
      const digest = "4".repeat(64);
      const other = key.replace(/[a-f0-9]{64}\.json$/, `${digest}.json`);
      const entry = { ...f.status.intent(), before_digest: digest };
      f.journalStore.write(
        other,
        new TextEncoder().encode(JSON.stringify(entry))
      );
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.posts).toBeEmpty();
    expect(f.status.receipts()).toBeEmpty();
  },
  timeout
);

test(
  "a missing journal listing or an unresolved receipt must block a matching verdict too",
  async () => {
    const f = await publishFixture("label");
    expect(await publish(f.writer)).toEqual(verified);
    const receipts = f.status.receipts();
    expect(receipts).toHaveLength(1);
    const row = f.journalStore.at(receipts[0].url.searchParams.get("name"));
    const key = receipts[0].url.searchParams.get("name");
    const prefix = key.slice(0, key.lastIndexOf("/") + 1);
    let denied = 0;
    f.status.hooks.intentRead = (url: URL) => {
      if (url.searchParams.get("prefix") === prefix) {
        denied++;
        return new Response(null, { status: 403 });
      }
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(denied).toBeGreaterThan(0);
    f.status.hooks.intentRead = undefined;
    row.live = undefined;
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.posts).toHaveLength(1);
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.receipts()).toHaveLength(1);
  },
  timeout
);

test(
  "only an intact confirmation and the exact GitHub history can finish publication",
  async () => {
    const f = await publishFixture("label");
    f.status.hooks.receipt = () => {
      f.status.state.statuses[0].target_url = pending().target_url;
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.receipts()).toHaveLength(1);
    expect(f.status.posts).toHaveLength(1);
    f.status.hooks.receipt = undefined;
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.posts).toHaveLength(1);
    expect(f.status.receipts()).toHaveLength(1);
  },
  timeout
);

test(
  "a matching run link and verdict alone cannot stand in for the controller's receipt",
  async () => {
    const f = await publishFixture("label");
    f.status.state.statuses = [
      status(805, "2026-12-01T10:01:00Z", {
        state: "success",
        description: "Protected preview E2E skipped [flows: none]",
        target_url: `https://github.com/Deskohub/deskohub-site/actions/runs/${f.writer.env.GITHUB_RUN_ID}`,
      }),
    ];
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.posts).toBeEmpty();
    expect(f.status.receipts()).toBeEmpty();
    expect(f.status.intents()).toBeEmpty();
  },
  timeout
);

test(
  "a changed creation time after the first readback cannot earn a receipt",
  async () => {
    const f = await publishFixture("label");
    const { state, hooks, posts, intents, receipts } = f.status;
    let readbacks = 0;
    hooks.read = () => {
      if (posts.length && ++readbacks === 2) {
        state.statuses[0].created_at = "2026-12-01T10:05:01Z";
      }
    };
    expect(await publish(f.writer)).toEqual(refused);
    expect(readbacks).toBeGreaterThanOrEqual(2);
    expect(receipts()).toBeEmpty();
    expect(await publish(f.writer)).toEqual(refused);
    expect(posts).toHaveLength(1);
    expect(intents()).toHaveLength(1);
    expect(receipts()).toBeEmpty();
  },
  timeout
);
