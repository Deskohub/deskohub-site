import { View } from "react-native";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { FieldLabel, fieldColumnStyle, fieldFrameStyles } from "../ui/field";
import { ListGroup, SectionHeader } from "../ui/list";
import { listRowLayout } from "../ui/list-row-layout";
import { Skeleton, SkeletonGroup, SkeletonRow } from "../ui/skeleton";
import { color, radius, space, touchTarget } from "../ui/tokens";
import { contentColumnWidth, useViewport, wideGutter } from "../ui/viewport";

export function AccountRowsSkeleton({
  label,
  rows = 2,
}: {
  readonly label: string;
  readonly rows?: number;
}) {
  return <SkeletonGroup rows={rows} label={label} />;
}

export function PasskeysSkeleton({ label }: { readonly label: string }) {
  return (
    <SkeletonGroup label={label}>
      <ListGroup>
        {[0, 1].map((row) => (
          <View key={row}>
            <View style={styles.row}>
              <Skeleton width={40} height={40} radius={radius.tile} />
              <View style={styles.text}>
                <Skeleton width="52%" height={16} radius={6} />
                <Skeleton width="40%" height={12} radius={5} />
              </View>
            </View>
            <View style={styles.actions}>
              <View style={styles.passkeyActions}>
                <View style={styles.passkeyAction}>
                  <Skeleton width={20} height={20} radius={10} />
                  <Skeleton width={44} height={12} radius={5} />
                </View>
                <View style={styles.passkeyAction}>
                  <Skeleton width={20} height={20} radius={10} />
                  <Skeleton width={48} height={12} radius={5} />
                </View>
              </View>
            </View>
          </View>
        ))}
      </ListGroup>
    </SkeletonGroup>
  );
}

export function PaymentMethodsSkeleton({ label }: { readonly label: string }) {
  return (
    <SkeletonGroup label={label}>
      <ListGroup>
        <SkeletonRow />
        <View style={styles.cardRow}>
          <Skeleton width="24%" height={12} radius={6} />
        </View>
      </ListGroup>
      <View style={styles.addButton}>
        <Skeleton width={196} height={touchTarget} radius={radius.pill} />
      </View>
    </SkeletonGroup>
  );
}

export function ProfileEditorSkeleton({
  label,
  wideTracks = false,
}: {
  readonly label: string;
  readonly wideTracks?: boolean;
}) {
  const locale = useAppLocale();
  const { availableWidth, fontScale, isWide, width } = useViewport();
  const badgeAbove = fontScale >= 1.3;
  const addressWraps = width < 420 && !wideTracks;
  const formWidth = Math.min(
    contentColumnWidth[wideTracks ? "wide" : "form"],
    availableWidth - 2 * wideGutter
  );
  const pairNames =
    isWide && !wideTracks && formWidth >= 440 && fontScale < 1.5;
  type ProfileSkeletonField = {
    readonly label: string;
    readonly optional?: string;
    readonly hint?: true;
  };
  const fields: readonly [
    ProfileSkeletonField,
    ProfileSkeletonField,
    ProfileSkeletonField,
  ] = [
    { label: m.profile_first_name_label({}, { locale }) },
    {
      label: m.profile_last_name_label({}, { locale }),
      optional: m.booking_details_optional_field({}, { locale }),
    },
    {
      label: m.profile_phone_label({}, { locale }),
      optional: m.booking_details_optional_field({}, { locale }),
      hint: true,
    },
  ];
  const fieldSkeleton = ({
    label: field,
    optional,
    hint,
  }: ProfileSkeletonField) => (
    <View key={field} style={fieldColumnStyle}>
      <FieldLabel label={field} optional={optional} />
      <Skeleton
        width="100%"
        height={fieldFrameStyles.base.minHeight}
        radius={radius.field}
      />
      {hint && <Skeleton width="42%" height={12} radius={5} />}
    </View>
  );
  return (
    <SkeletonGroup label={label}>
      <View
        style={[
          styles.form,
          wideTracks && styles.wideProfile,
          wideTracks && styles.tracks,
        ]}
      >
        <View
          style={[
            styles.profile,
            wideTracks && styles.wideProfile,
            wideTracks && styles.track,
          ]}
        >
          <View style={styles.avatarSection}>
            <View
              style={[styles.avatarPhoto, wideTracks && styles.inlinePhoto]}
            >
              <View style={styles.avatar}>
                <Skeleton width={88} height={88} radius={44} />
                <View style={styles.cameraPlaceholder}>
                  <Skeleton width={44} height={44} radius={22} />
                </View>
              </View>
              <View style={styles.avatarActions}>
                <Skeleton width={72} height={14} radius={6} />
              </View>
            </View>
          </View>
          <View style={wideTracks && styles.track}>
            <SectionHeader title={m.profile_email_label({}, { locale })} />
            <ListGroup>
              <View
                style={[
                  listRowLayout.row,
                  listRowLayout.withDescription,
                  styles.emailRow,
                ]}
              >
                <Skeleton width={40} height={40} radius={radius.tile} />
                <View style={[listRowLayout.text, styles.emailText]}>
                  {badgeAbove && (
                    <View style={styles.emailBadgeAbove}>
                      <Skeleton width={64} height={18} radius={9} />
                    </View>
                  )}
                  <View style={styles.emailTitleLine}>
                    <View style={styles.addressLines}>
                      <Skeleton
                        width={addressWraps ? "84%" : "48%"}
                        height={16}
                        radius={6}
                      />
                      {addressWraps && (
                        <Skeleton width="62%" height={16} radius={6} />
                      )}
                    </View>
                    {!badgeAbove && (
                      <Skeleton width={62} height={18} radius={9} />
                    )}
                  </View>
                  <Skeleton width="58%" height={12} radius={5} />
                </View>
              </View>
            </ListGroup>
          </View>
        </View>
        <View style={[styles.fields, wideTracks && styles.track]}>
          <SectionHeader
            title={m.profile_identity_section({}, { locale })}
            first={wideTracks}
          />
          {pairNames ? (
            <>
              <View style={[styles.identityFields, styles.pairedFields]}>
                {fields.slice(0, 2).map((field) => (
                  <View key={field.label} style={styles.track}>
                    {fieldSkeleton(field)}
                  </View>
                ))}
              </View>
              <View style={styles.halfField}>{fieldSkeleton(fields[2])}</View>
            </>
          ) : (
            <View style={styles.identityFields}>
              {fields.map((field) => fieldSkeleton(field))}
            </View>
          )}
        </View>
      </View>
    </SkeletonGroup>
  );
}

export function BillingEditorSkeleton({ label }: { readonly label: string }) {
  const locale = useAppLocale();
  return (
    <SkeletonGroup label={label}>
      <SectionHeader first title={m.billing_invoices_go_to({}, { locale })} />
      <View style={styles.choices}>
        {[0, 1, 2].map((row) => (
          <View key={row} style={styles.choiceCard}>
            <Skeleton width={20} height={20} radius={10} />
            <View style={styles.choiceText}>
              <Skeleton
                width={row === 0 ? "42%" : "36%"}
                height={15}
                radius={6}
              />
              <Skeleton width="71%" height={12} radius={5} />
            </View>
          </View>
        ))}
      </View>
    </SkeletonGroup>
  );
}

export function DeletionContentSkeleton({ label }: { readonly label: string }) {
  const locale = useAppLocale();
  return (
    <SkeletonGroup label={label}>
      <View style={styles.form}>
        <View style={styles.dangerHead}>
          <Skeleton width={56} height={56} radius={28} />
          <Skeleton width="54%" height={22} radius={8} />
          <Skeleton width="94%" height={15} radius={6} />
          <Skeleton width="82%" height={15} radius={6} />
        </View>
        <SectionHeader title={m.danger_heading({}, { locale })} />
        <ListGroup>
          {[0, 1, 2].map((row) => (
            <SkeletonRow key={row} />
          ))}
        </ListGroup>
        <View style={styles.confirm}>
          <Skeleton width={22} height={22} radius={5} />
          <Skeleton width="74%" height={16} radius={6} />
        </View>
      </View>
    </SkeletonGroup>
  );
}

export function OnboardingSkeleton({ label }: { readonly label: string }) {
  const locale = useAppLocale();
  return (
    <SkeletonGroup label={label}>
      <View style={styles.form}>
        <View style={styles.stepHead}>
          <Skeleton width="54%" height={22} radius={7} />
          <Skeleton width="100%" height={4} radius={2} />
        </View>
        <SectionHeader title={m.profile_identity_section({}, { locale })} />
        <View style={styles.fields}>
          {[0, 1, 2].map((row) => (
            <View key={row} style={fieldColumnStyle}>
              <Skeleton width="30%" height={14} radius={6} />
              <Skeleton
                width="100%"
                height={fieldFrameStyles.base.minHeight}
                radius={radius.field}
              />
            </View>
          ))}
        </View>
        <Skeleton width="100%" height={touchTarget} radius={radius.pill} />
      </View>
    </SkeletonGroup>
  );
}

const styles = {
  row: {
    alignItems: "center" as const,
    flexDirection: "row" as const,
    gap: 14,
    minHeight: 72,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  text: { flex: 1, gap: space.sm },
  actions: {
    alignSelf: "stretch" as const,
    marginLeft: 70,
    paddingBottom: space.lg,
  },
  passkeyActions: {
    alignItems: "center" as const,
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    gap: space.xs,
  },
  passkeyAction: {
    alignItems: "center" as const,
    flexDirection: "row" as const,
    gap: space.sm,
    minHeight: 40,
    paddingHorizontal: space.lg,
  },
  cardRow: {
    minHeight: 44,
    justifyContent: "center" as const,
    paddingHorizontal: space.lg,
  },
  addButton: { alignItems: "center" as const, marginTop: space.md },
  form: { gap: space.md },
  profile: { gap: space.md },
  wideProfile: { gap: space.xxl },
  tracks: {
    alignItems: "flex-start" as const,
    flexDirection: "row" as const,
    gap: space.xxl,
  },
  track: { flex: 1, minWidth: 0 },
  avatarSection: {
    alignItems: "center" as const,
    gap: space.xs,
    paddingTop: space.xs,
  },
  avatarPhoto: { alignItems: "center" as const, gap: space.xs },
  inlinePhoto: {
    alignSelf: "stretch" as const,
    flexDirection: "row" as const,
    gap: space.lg,
  },
  avatar: { height: 88, position: "relative" as const, width: 88 },
  cameraPlaceholder: { bottom: -4, position: "absolute" as const, right: -12 },
  avatarActions: {
    alignItems: "center" as const,
    flexDirection: "row" as const,
    flexShrink: 1,
    flexWrap: "wrap" as const,
    justifyContent: "center" as const,
    minHeight: 40,
  },
  emailRow: { alignItems: "flex-start" as const },
  emailText: { gap: space.xxs, paddingTop: space.xxs },
  emailTitleLine: {
    alignItems: "flex-start" as const,
    flexDirection: "row" as const,
    gap: space.sm,
  },
  addressLines: { flex: 1, gap: space.xxs, minWidth: 0 },
  emailBadgeAbove: { alignSelf: "flex-end" as const },
  fields: { gap: space.lg },
  identityFields: { gap: space.md },
  pairedFields: {
    alignItems: "flex-start" as const,
    flexDirection: "row" as const,
  },
  halfField: { paddingRight: space.lg / 2, width: "50%" as const },
  choices: { gap: space.sm },
  choiceCard: {
    alignItems: "center" as const,
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.card,
    borderWidth: 1,
    flexDirection: "row" as const,
    gap: space.md,
    minHeight: 72,
    padding: space.md,
  },
  choiceText: { flex: 1, gap: space.xs },
  dangerHead: { gap: space.md },
  confirm: {
    alignItems: "center" as const,
    flexDirection: "row" as const,
    gap: space.md,
    minHeight: touchTarget,
  },
  stepHead: { gap: space.sm },
};
