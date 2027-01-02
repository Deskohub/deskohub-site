import type {
  CustomerAccountState,
  CustomerProfile,
} from "@deskohub/workspace-customer-api";
import {
  type AccountRelease,
  type AccountSection,
  accountIndexModel,
} from "./account-gating";

/** Initials for an account without a photo, from the saved name. */
export const initialsOf = (profile: CustomerProfile) =>
  [profile.firstName, profile.lastName ?? ""]
    .map((name) => name.trim().charAt(0).toLocaleUpperCase())
    .join("");

/** Who is signed in, as the Account tab's masthead shows it. */
export interface AccountIdentity {
  readonly email: string;
  /** The profile's name; absent until the profile exists. */
  readonly name?: string;
  readonly initials?: string;
  readonly photoUrl?: string;
}

/**
 * What a row's second line says about the section's current state, as data:
 * the screen words it.
 */
export type AccountRowSubtitle =
  | { readonly kind: "passes"; readonly count: number }
  | { readonly kind: "language" }
  | { readonly kind: "security"; readonly passkeys: number }
  | { readonly kind: "assistants"; readonly connected: number }
  | {
      readonly kind: "billing";
      readonly invoicing: "none" | "personal" | "business";
    }
  /** Nobody counts toward the discount yet: what each invite earns. */
  | { readonly kind: "referral-offer"; readonly discountPerInvitee: string }
  /** The discount the invited friends currently earn. */
  | { readonly kind: "referral-earned"; readonly discount: string }
  | { readonly kind: "legal" };

/** A row the Account tab links from. */
export type AccountRowSection = Exclude<AccountSection, "complete">;

export interface AccountRow {
  readonly section: AccountRowSection;
  readonly subtitle?: AccountRowSubtitle;
}

/** The headings of the Account tab's section cards. */
export type AccountGroupHeading =
  | "billing"
  | "preferences"
  | "membership"
  | "access";

export interface AccountGroup {
  /** Absent on the first group, which sits on the masthead. */
  readonly heading?: AccountGroupHeading;
  readonly rows: ReadonlyArray<AccountRow>;
}

export interface AccountRootModel {
  readonly identity: AccountIdentity;
  /** The account needs a profile first: the card that leads to it. */
  readonly completionCard: boolean;
  readonly profileDestination: "profile" | "complete" | undefined;
  readonly groups: ReadonlyArray<AccountGroup>;
}

const identityOf = (account: CustomerAccountState): AccountIdentity => {
  if (account.kind !== "linked") return { email: account.email };
  const photo =
    account.avatar.kind === "available" ? account.avatar.avatar : null;
  return {
    email: account.email,
    name: [account.profile.firstName, account.profile.lastName ?? ""]
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .join(" "),
    initials: initialsOf(account.profile),
    ...(photo !== null && { photoUrl: photo.url }),
  };
};

const subtitleOf = (
  section: AccountRowSection,
  account: CustomerAccountState,
  firstGroupedWithLegal: boolean,
  release: AccountRelease | undefined
): AccountRowSubtitle | undefined => {
  switch (section) {
    case "language":
      return { kind: "language" };
    case "security": {
      // Without the list (the read failed), the row claims nothing about it.
      const passkeys = account.passkeys?.passkeys;
      return passkeys == null
        ? undefined
        : { kind: "security", passkeys: passkeys.length };
    }
    case "assistants":
      return account.assistants == null
        ? undefined
        : { kind: "assistants", connected: account.assistants.length };
    case "billing":
      return account.kind === "linked"
        ? {
            kind: "billing",
            invoicing: account.profile.billing?.kind ?? "none",
          }
        : undefined;
    case "referrals": {
      if (account.kind !== "linked" || account.referrals === undefined)
        return undefined;
      const { summary, discountPerInvitee } = account.referrals;
      if (summary.eligibleInviteeCount > 0)
        return { kind: "referral-earned", discount: summary.discount };
      // An older Workspace doesn't say the rate; the row then claims none.
      return discountPerInvitee === undefined
        ? undefined
        : { kind: "referral-offer", discountPerInvitee };
    }
    case "legal":
      // Marketing emails need a profile, so before it the row names no part.
      return firstGroupedWithLegal ? undefined : { kind: "legal" };
    case "passes": {
      const count = release?.passes?.activeCount;
      return count === undefined ? undefined : { kind: "passes", count };
    }
    case "profile":
    case "payment-methods":
    case "invoices":
    case "danger":
      return undefined;
  }
};

/**
 * The rows that work whichever account is signed in, for an account that
 * couldn't be read: none of them claims anything about it.
 */
export const unreadAccountGroups: ReadonlyArray<AccountGroup> = [
  {
    heading: "preferences",
    rows: [
      { section: "language", subtitle: { kind: "language" } },
      { section: "legal" },
    ],
  },
];

/**
 * What the Account tab shows for a GET /account result, grouped into the
 * sections customers look for. The profile is presented as its own card.
 * Which sections show is `accountIndexModel`'s gating for the app's releases.
 */
export const accountRootModel = (
  account: CustomerAccountState,
  release?: AccountRelease
): AccountRootModel => {
  const visible = accountIndexModel(account, release).sections;
  const sections = visible.filter(
    (section): section is AccountRowSection => section !== "complete"
  );
  const completionCard = account.kind === "completion-required";
  const row = (section: AccountRowSection): AccountRow => {
    const subtitle = subtitleOf(section, account, completionCard, release);
    return subtitle === undefined ? { section } : { section, subtitle };
  };
  const rowsInOrder = (order: ReadonlyArray<AccountRowSection>) =>
    order.filter((section) => sections.includes(section)).map(row);
  const groups: ReadonlyArray<AccountGroup> = [
    {
      heading: "billing",
      rows: rowsInOrder(["invoices", "billing", "payment-methods"]),
    },
    {
      heading: "preferences",
      rows: rowsInOrder(["language", "legal", "danger"]),
    },
    {
      heading: "membership",
      rows: rowsInOrder(["passes", "referrals"]),
    },
    {
      heading: "access",
      rows: rowsInOrder(["security", "assistants"]),
    },
  ];
  return {
    identity: identityOf(account),
    completionCard,
    profileDestination: visible.find(
      (section) => section === "profile" || section === "complete"
    ),
    groups: groups.filter((group) => group.rows.length > 0),
  };
};
