import { type AccountTabName, accountTabs } from "../navigation/account-tabs";

/** Keep the parent destination selected while its flow is open above the tabs. */
export const signedInDestination = (
  segments: readonly string[]
): AccountTabName | undefined => {
  const [, group, screen] = segments;
  const destination = group === "(tabs)" ? screen : group;
  // Passes open above the tabs from the Account tab.
  if (destination === "passes") return "account";
  return accountTabs.find(({ name }) => name === destination)?.name;
};
