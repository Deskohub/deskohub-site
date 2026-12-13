import { StyleSheet, View } from "react-native";
import { Card } from "../../ui/card";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { space, touchTarget } from "../../ui/tokens";
import { checkoutTrackStyles, useCheckoutLayout } from "./checkout-layout";

export function CheckoutSkeleton({
  label,
  choices = false,
}: {
  readonly label: string;
  readonly choices?: boolean;
}) {
  const split = useCheckoutLayout().contentWidth === "wide";
  return (
    <SkeletonGroup label={label}>
      <View style={[styles.group, split && checkoutTrackStyles.container]}>
        <View style={[styles.group, split && checkoutTrackStyles.track]}>
          <Skeleton width="44%" height={20} />
          <Card>
            <View style={styles.row}>
              <Skeleton width={choices ? 72 : 44} height={choices ? 60 : 44} />
              <View style={styles.lines}>
                <Skeleton width="60%" height={18} />
                <Skeleton width="88%" height={14} />
              </View>
            </View>
          </Card>
          {choices && (
            <Card>
              <View style={styles.row}>
                <Skeleton width={72} height={60} />
                <View style={styles.lines}>
                  <Skeleton width="55%" height={18} />
                  <Skeleton width="75%" height={14} />
                </View>
              </View>
            </Card>
          )}
        </View>
        <View style={[styles.group, split && checkoutTrackStyles.track]}>
          <Skeleton width="36%" height={20} />
          <Skeleton width="100%" height={touchTarget} />
          <Skeleton width="100%" height={touchTarget} />
        </View>
      </View>
    </SkeletonGroup>
  );
}
const styles = StyleSheet.create({
  group: { gap: space.md },
  row: { flexDirection: "row", alignItems: "center", gap: space.md },
  lines: { flex: 1, gap: space.sm },
});
