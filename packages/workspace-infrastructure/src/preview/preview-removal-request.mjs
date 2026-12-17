// A provider can take time to check live identity and contents after
// recording its intent. Recheck that exact intent and held lease before
// forwarding the one irreversible request. Never reopen on a refusal.
export function previewRemovalRequest(request, owned, recheck) {
  let attempted = false;
  return async (url, init) => {
    if (init.method === "DELETE") {
      if (attempted) throw new Error("Repeated preview deletion");
      attempted = true;
      if (init.signal?.aborted || await owned() !== true || await recheck() !== true ||
          await owned() !== true || init.signal?.aborted) {
        throw new Error("Preview removal no longer authorized");
      }
    }
    return request(url, init);
  };
}
