import assert from "node:assert/strict";

// Synthetic versioned approval object shared by the operator setup tests and
// the controller journey. No fixture bootstraps a live generation implicitly.
export const approvalStorage = ({ bucket, key, hooks = {} }) => {
  const json = (body, status = 200) => Response.json(body, { status });
  const state = { versions: [] };
  let nextGeneration = 1700000000000001n;
  const live = () => state.versions.find((version) => version.state === "live");
  // A test can seed this ledger with the generation produced by an
  // earlier dispatch. An ordinary write must still allocate a new one.
  const allocate = () => {
    while (state.versions.some((version) => version.generation === String(nextGeneration))) nextGeneration++;
    return String(nextGeneration++);
  };
  state.put = (bytes, generation = allocate()) => {
    for (const version of state.versions) if (version.state === "live") version.state = "noncurrent";
    const version = { generation, bytes, state: "live" };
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
    const items = typeof prefix === "string" && key.startsWith(prefix)
      ? state.versions.filter(matches).map(({ generation }) => ({ bucket, name: key, generation }))
      : [];
    return json(items.length ? { items } : {});
  };

  const object = (url) => {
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
