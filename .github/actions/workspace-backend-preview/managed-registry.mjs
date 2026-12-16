// Treat a repository as available only when Alchemy owns that exact
// incarnation. The absence of either half on its own is not an empty PR.
import { absent, present, unknown } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { observePreviewImageRepository } from "./registry-policy.mjs";
import { observePreviewRegistryState } from "./registry-state.mjs";

export const observeManagedRegistry = async ({ desired: input, accessToken, request }) => {
  const desired = canonicalDesired(input);
  if (!desired) return unknown("registry-unverified");
  const scope = { desired, accessToken, request };
  const registry = await observePreviewImageRepository(scope);
  if (registry.state === "unknown") return registry;
  const stack = await observePreviewRegistryState(scope);
  if (registry.state === "absent" && stack.state === "absent") return absent();
  if (registry.state === "present" && stack.state === "present" &&
      registry.value.created === stack.value.created) {
    return present(stack.value);
  }
  return unknown("registry-unverified");
};
