/** Keep the parent destination selected while its flow is open above the tabs. */
export function signedInDestination(segments: readonly string[]) {
  const [, group, screen] = segments;
  const destination = group === "(tabs)" ? screen : group;
  switch (destination) {
    case "today":
    case "book":
    case "account":
    case "reservations":
      return destination;
    case "passes":
      return "account";
    default:
      return undefined;
  }
}
