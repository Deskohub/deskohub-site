import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Effect } from "effect";
import { revalidateTag, updateTag } from "next/cache";

export const runMutation = <A, E, R>(
  mutation: Effect.Effect<
    { readonly result: A; readonly invalidated: readonly WorkspaceCacheTag[] },
    E,
    R
  >,
  boundary: "action" | "route"
) =>
  mutation.pipe(
    Effect.flatMap(({ result, invalidated }) =>
      Effect.forEach(
        new Set(invalidated),
        (tag) =>
          Effect.try(() => {
            if (boundary === "action") {
              updateTag(tag);
            } else {
              revalidateTag(tag, { expire: 0 });
            }
          }).pipe(
            Effect.catch(() =>
              Effect.logError("Workspace mutation cache invalidation failed", {
                tag,
              })
            )
          ),
        { discard: true }
      ).pipe(Effect.as(result))
    )
  );
