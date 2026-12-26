import assert from "node:assert/strict";

// Synthetic versioned approval object shared by the operator setup tests and
// the controller journey. No fixture bootstraps a live generation implicitly.
//
// Every put records a provider creation time, and the version it replaces
// gets the same instant as its deletion time. The fake clock starts in the
// past and advances one millisecond per put, so two puts in the same real
// millisecond still get distinct, ordered instants and no evidence lies in
// the future. Listings return those times only when the caller's `fields`
// asks for them, and a `generation` media read serves that exact stored
// version, so earlier callers see the same responses as before.
const firstPutAt = Date.parse("2026-01-01T00:00:00.000Z");

export const approvalStorage = ({ bucket, key, hooks = {} }) => {
  const json = (body, status = 200) => Response.json(body, { status });
  const state = { versions: [] };
  let nextGeneration = 1700000000000001n;
  let clock = firstPutAt;
  const live = () => state.versions.find((version) => version.state === "live");
  // A test can seed this ledger with the generation produced by an
  // earlier dispatch. An ordinary write must still allocate a new one.
  const allocate = () => {
    while (state.versions.some((version) => version.generation === String(nextGeneration))) nextGeneration++;
    return String(nextGeneration++);
  };
  state.put = (bytes, generation = allocate()) => {
    const at = new Date(clock++).toISOString();
    for (const version of state.versions) {
      if (version.state !== "live") continue;
      version.state = "noncurrent";
      version.timeDeleted = at;
    }
    const version = { generation, bytes, state: "live", timeCreated: at };
    state.versions.push(version);
    return version;
  };

  const listing = (url) => {
    const prefix = url.searchParams.get("prefix");
    const matches = (version) => {
      if (url.searchParams.get("softDeleted") === "true") return version.state === "soft-deleted";
      if (url.searchParams.get("versions") === "true") return version.state !== "soft-deleted";
      return version.state === "live";
    };
    const fields = /items\(([^)]*)\)/.exec(url.searchParams.get("fields") ?? "")?.[1]?.split(",") ?? [];
    const times = ["timeCreated", "timeDeleted"].filter((field) => fields.includes(field));
    const item = (version) => ({
      bucket,
      name: key,
      generation: version.generation,
      ...Object.fromEntries(times.filter((field) => version[field] !== undefined).map((field) => [field, version[field]])),
    });
    const items = typeof prefix === "string" && key.startsWith(prefix)
      ? state.versions.filter(matches).map(item)
      : [];
    return json(items.length ? { items } : {});
  };

  const object = (url) => {
    const pinned = url.searchParams.get("generation");
    if (pinned !== null && url.searchParams.get("alt") === "media") {
      const version = state.versions.find((other) => other.generation === pinned && other.state !== "soft-deleted");
      if (!version) return json({ error: { code: 404, message: "synthetic not found" } }, 404);
      if (url.searchParams.get("ifGenerationMatch") !== pinned) return json({ error: { code: 412 } }, 412);
      return new Response(version.bytes, { status: 200, headers: { "x-goog-generation": version.generation } });
    }
    const current = live();
    if (!current) return json({ error: { code: 404, message: "synthetic not found" } }, 404);
    if (url.searchParams.get("alt") === "media") {
      if (url.searchParams.get("ifGenerationMatch") !== current.generation) return json({ error: { code: 412 } }, 412);
      return new Response(current.bytes, { status: 200, headers: { "x-goog-generation": current.generation } });
    }
    return json({ bucket, name: key, generation: current.generation });
  };

  const upload = (url, init) => {
    assert.equal(url.searchParams.get("name"), key);
    const apply = () => {
      const match = url.searchParams.get("ifGenerationMatch");
      if (match !== (live()?.generation ?? "0")) return undefined;
      return state.put(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
    };
    if (hooks.upload) return hooks.upload({ apply, state, init });
    const written = apply();
    if (!written) return json({ error: { code: 412, message: "synthetic not found" } }, 412);
    return json({ bucket, name: key, generation: written.generation });
  };

  return { ...state, live, listing, object, upload };
};
