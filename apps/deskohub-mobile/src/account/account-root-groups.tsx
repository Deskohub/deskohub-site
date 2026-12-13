import { getLocaleDefinition } from "@deskohub/i18n/locale-registry";
import { Match } from "effect";
import { useRouter } from "expo-router";
import Bot from "lucide-react-native/icons/bot";
import Building from "lucide-react-native/icons/building";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import CreditCard from "lucide-react-native/icons/credit-card";
import FileText from "lucide-react-native/icons/file-text";
import Gift from "lucide-react-native/icons/gift";
import Languages from "lucide-react-native/icons/languages";
import Receipt from "lucide-react-native/icons/receipt";
import Shield from "lucide-react-native/icons/shield";
import Ticket from "lucide-react-native/icons/ticket";
import Trash2 from "lucide-react-native/icons/trash-2";
import User from "lucide-react-native/icons/user";
import type { ReactElement } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { Card } from "../ui/card";
import { Button } from "../ui/controls";
import { emailWithBreak } from "../ui/email-with-break";
import { Icon, type IconComponent } from "../ui/icon";
import { ListGroup, ListRow, SectionHeader } from "../ui/list";
import { Skeleton, SkeletonRow } from "../ui/skeleton";
import { Text } from "../ui/text";
import { color, radius, space } from "../ui/tokens";
import { useViewport } from "../ui/viewport";
import { AccountAvatar } from "./account-avatar";
import { accountSectionHref } from "./account-gating";
import type { AccountSectionMenu } from "./account-root";
import type {
  AccountGroup,
  AccountGroupHeading,
  AccountIdentity,
  AccountRowSection,
  AccountRowSubtitle,
} from "./account-root-model";
import { formatExactReferralDiscount } from "./referrals/referrals";

const rowIcon: Record<AccountRowSection, IconComponent> = {
  profile: User,
  passes: Ticket,
  security: Shield,
  assistants: Bot,
  billing: Building,
  "payment-methods": CreditCard,
  invoices: Receipt,
  language: Languages,
  referrals: Gift,
  legal: FileText,
  danger: Trash2,
};

const rowLabel = (section: AccountRowSection, locale: AppLocale) =>
  ({
    profile: m.account_section_profile,
    passes: m.account_section_passes,
    security: m.account_section_security,
    assistants: m.account_section_assistants,
    billing: m.account_section_billing,
    "payment-methods": m.account_section_payment_methods,
    invoices: m.account_section_invoices,
    language: m.account_section_language,
    referrals: m.account_section_referrals,
    legal: m.account_section_legal,
    danger: m.account_section_danger,
  })[section]({}, { locale });

const headingLabel = (heading: AccountGroupHeading, locale: AppLocale) =>
  ({
    billing: m.account_group_billing,
    preferences: m.account_group_preferences,
    membership: m.account_group_membership,
    access: m.account_group_access,
  })[heading]({}, { locale });

/** The linked profile card at the top of the Account overview. */
export function AccountProfileCard({
  identity,
  destination,
  menu,
}: {
  readonly identity: AccountIdentity;
  readonly destination: "complete" | "profile" | undefined;
  readonly menu?: AccountSectionMenu;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const { activeSection, openSection } = menu ?? {};
  const noProfile = destination === "complete";
  const name = noProfile
    ? m.account_identity_no_profile({}, { locale })
    : identity.name;
  const identityContent = (
    <>
      <AccountAvatar
        tone="on-paper"
        {...(identity.initials !== undefined && {
          initials: identity.initials,
        })}
        {...(identity.photoUrl !== undefined && {
          photoUrl: identity.photoUrl,
        })}
      />
      <View style={styles.profileText}>
        {name !== undefined && name !== "" && (
          <Text variant="dialogTitle" role="heading" aria-level={2}>
            {name}
          </Text>
        )}
        <Text variant="bodySmall" style={styles.profileEmail}>
          {emailWithBreak(identity.email)}
        </Text>
      </View>
    </>
  );
  if (!destination)
    return (
      <Card padding="none">
        <View style={styles.profileCard}>{identityContent}</View>
      </Card>
    );
  return (
    <Card padding="none">
      <Pressable
        role="link"
        aria-label={
          noProfile
            ? m.account_gate_profile_title({}, { locale })
            : m.account_section_profile({}, { locale })
        }
        aria-current={activeSection === "profile" ? "page" : undefined}
        onPress={() => {
          if (noProfile) router.push(accountSectionHref.complete);
          else if (menu !== undefined) openSection?.("profile");
          else router.push(accountSectionHref.profile);
        }}
        style={({ pressed }) => [
          styles.profileCard,
          activeSection === "profile" && styles.activeProfile,
          pressed && styles.pressed,
        ]}
      >
        {identityContent}
        <Icon icon={ChevronRight} size={22} color={color.action} />
      </Pressable>
    </Card>
  );
}

/** The profile card's loading shape, used with the same account skeleton pulse. */
export function AccountProfileSkeleton() {
  return (
    <Card padding="none">
      <View aria-hidden style={styles.profileCard}>
        <Skeleton width={56} height={56} radius={28} />
        <View style={styles.profileText}>
          <Skeleton width="58%" height={17} radius={7} />
          <Skeleton width="72%" height={12} radius={6} />
        </View>
        <Skeleton width={20} height={20} radius={10} />
      </View>
    </Card>
  );
}

function AccountGroupLayout<Group extends Pick<AccountGroup, "heading">>({
  groups,
  children,
  menu,
}: {
  readonly groups: readonly Group[];
  readonly children: (group: Group) => ReactElement;
  readonly menu?: AccountSectionMenu;
}) {
  const { availableWidth, fontScale } = useViewport();
  const twoColumns =
    menu === undefined && availableWidth >= 700 && fontScale < 1.3;
  const left: Group[] = [];
  const right: Group[] = [];
  for (const group of groups) {
    if (group.heading === "billing" || group.heading === "access") {
      left.push(group);
    } else {
      right.push(group);
    }
  }
  if (!twoColumns || !left.length || !right.length) {
    return <View style={styles.groups}>{groups.map(children)}</View>;
  }
  return (
    <View style={styles.twoColumns}>
      <View style={styles.column}>{left.map(children)}</View>
      <View style={styles.column}>{right.map(children)}</View>
    </View>
  );
}

/** Skeleton cards mirror the overview's category layout at the current width. */
export function AccountRootSkeleton({
  menu,
}: {
  readonly menu?: AccountSectionMenu;
}) {
  const placeholders = [
    { heading: "billing", rows: ["invoice", "details", "payment-methods"] },
    { heading: "preferences", rows: ["language", "privacy", "delete"] },
    { heading: "membership", rows: ["passes"] },
    { heading: "access", rows: ["security", "assistants"] },
  ] as const;
  return (
    <View aria-hidden style={styles.groups}>
      <AccountGroupLayout menu={menu} groups={placeholders}>
        {({ heading, rows }) => (
          <View key={heading}>
            <Skeleton
              width={heading === "membership" ? "68%" : "43%"}
              height={18}
              radius={7}
            />
            <ListGroup>
              {rows.map((row) => (
                <SkeletonRow key={row} />
              ))}
            </ListGroup>
          </View>
        )}
      </AccountGroupLayout>
      <ListGroup>
        {[0, 1, 2, 3, 4].map((row) => (
          <View key={row} style={styles.resourceSkeletonRow}>
            <Skeleton
              width={["42%", "35%", "48%", "40%", "31%"][row] ?? "40%"}
              height={14}
              radius={6}
            />
            <Skeleton width={18} height={18} radius={9} />
          </View>
        ))}
      </ListGroup>
    </View>
  );
}

/** A row's second line, worded for the locale. */
export const accountRowSubtitleText = (
  subtitle: AccountRowSubtitle,
  locale: AppLocale
): string =>
  Match.value(subtitle).pipe(
    Match.discriminatorsExhaustive("kind")({
      passes: ({ count }) => m.account_row_active_passes({ count }, { locale }),
      language: () => getLocaleDefinition(locale).nativeName,
      security: ({ passkeys }) => {
        if (passkeys === 0)
          return m.account_row_security_email_code({}, { locale });
        if (passkeys === 1)
          return m.account_row_security_one_passkey({}, { locale });
        return m.account_row_security_passkeys({ count: passkeys }, { locale });
      },
      assistants: ({ connected }) =>
        connected === 0
          ? m.account_row_assistants_none({}, { locale })
          : m.account_row_assistants_connected(
              { count: connected },
              { locale }
            ),
      billing: ({ invoicing }) =>
        ({
          none: m.account_row_billing_none,
          personal: m.account_row_billing_personal,
          business: m.account_row_billing_business,
        })[invoicing]({}, { locale }),
      "referral-offer": ({ discountPerInvitee }) =>
        m.account_row_referral_offer(
          {
            discount: formatExactReferralDiscount(discountPerInvitee, locale),
          },
          { locale }
        ),
      "referral-earned": ({ discount }) =>
        m.account_row_referral_earned(
          { discount: formatExactReferralDiscount(discount, locale) },
          { locale }
        ),
      legal: () => m.account_row_legal({}, { locale }),
    })
  );

/**
 * The Account tab's groups of section rows, each after its heading (the
 * first, on the masthead, has none), the Danger zone's row in crimson.
 */
export function AccountRootGroups({
  groups,
  menu,
}: {
  readonly groups: ReadonlyArray<AccountGroup>;
  readonly menu?: AccountSectionMenu;
}) {
  const locale = useAppLocale();
  const router = useRouter();

  return (
    <AccountGroupLayout menu={menu} groups={groups}>
      {(group) => (
        <View key={group.heading ?? "first"}>
          {group.heading !== undefined && (
            <SectionHeader title={headingLabel(group.heading, locale)} first />
          )}
          <ListGroup>
            {group.rows.map(({ section, subtitle }) => (
              <ListRow
                key={section}
                icon={rowIcon[section]}
                label={rowLabel(section, locale)}
                {...(subtitle !== undefined && {
                  description: accountRowSubtitleText(subtitle, locale),
                })}
                destructive={section === "danger"}
                {...(menu !== undefined && {
                  active: section === menu.activeSection,
                  trailing: "none" as const,
                })}
                onPress={() => {
                  if (menu === undefined) {
                    router.push(accountSectionHref[section]);
                  } else menu.openSection(section);
                }}
              />
            ))}
          </ListGroup>
        </View>
      )}
    </AccountGroupLayout>
  );
}

/**
 * The Account tab's next step before the profile exists: a plain icon on
 * the title's line, one line on why, and the button to the profile form.
 */
export function ProfileCompletionCard() {
  const locale = useAppLocale();
  const router = useRouter();
  return (
    <Card>
      <View style={styles.card}>
        <View style={styles.titleLine}>
          <Icon icon={User} size={24} color={color.action} />
          <Text variant="headline" role="heading" style={styles.title}>
            {m.account_gate_profile_title({}, { locale })}
          </Text>
        </View>
        <Text variant="bodySmall">
          {m.account_gate_profile_body({}, { locale })}
        </Text>
        <Button
          label={m.account_section_complete({}, { locale })}
          onPress={() => router.push(accountSectionHref.complete)}
        />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  groups: { gap: space.xl },
  twoColumns: { flexDirection: "row", gap: space.lg },
  column: { flex: 1, gap: space.xl },
  resourceSkeletonRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 56,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  profileCard: {
    alignItems: "center",
    borderRadius: radius.card,
    flexDirection: "row",
    gap: space.md,
    minHeight: 88,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  activeProfile: { backgroundColor: color.actionTint },
  pressed: { backgroundColor: color.pressed },
  profileText: { flex: 1, gap: space.xxs, minWidth: 0 },
  profileEmail: { color: color.ink3 },
  card: { gap: space.md },
  titleLine: { alignItems: "center", flexDirection: "row", gap: space.md },
  title: { flex: 1 },
});
