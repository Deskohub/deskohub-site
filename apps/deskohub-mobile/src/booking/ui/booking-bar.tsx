import type { Money } from "@deskohub/workspace-customer-api";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import Info from "lucide-react-native/icons/info";
import { useRef, useState } from "react";
import {
  type GestureResponderEvent,
  LayoutAnimation,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { Button } from "../../ui/controls";
import { Icon, type IconComponent } from "../../ui/icon";
import { useLiveRegionAnnouncement } from "../../ui/live-announcement";
import { idleLiveRegionLayout } from "../../ui/notice-presentation";
import { useReducedMotion } from "../../ui/reduced-motion";
import { Skeleton } from "../../ui/skeleton";
import { Text } from "../../ui/text";
import { useToastObstruction } from "../../ui/toast";
import { color, space, touchTarget, typeScale } from "../../ui/tokens";
import {
  type ContentWidth,
  contentColumnWidth,
  useContentColumn,
  useViewport,
  wideGutter,
} from "../../ui/viewport";
import type { PriceBreakdown, PriceLine } from "./price-breakdown";
import type { PriceLineDescription } from "./price-line-description";
import { PriceLines, wasPriceLabel } from "./price-lines";

/** What the bar shows on the right of its summary. */
export type BookingBarPrice =
  /** Nothing priced yet: loading, or the quote failed. */
  | { readonly kind: "none" }
  /** The space for a pending catalog amount and any accompanying unit. */
  | {
      readonly kind: "loading-rate";
      readonly unit?: string;
      readonly itemized?: boolean;
    }
  /** A new quote is on its way: "Updating price…", announced. */
  | { readonly kind: "updating" }
  /**
   * A price before the selection is complete: the from-price with its unit
   * such as "per day", or a chosen option's price without one. It opens
   * only when `itemized` gives the lines it adds up from.
   */
  | {
      readonly kind: "from";
      readonly amount: Money;
      readonly was?: Money;
      readonly unit?: string;
      readonly itemized?: ItemizedPrice;
    }
  /** The quoted total, which opens to its itemized lines. */
  | {
      readonly kind: "quoted";
      readonly breakdown: PriceBreakdown;
      readonly describeLine: (line: PriceLine) => PriceLineDescription;
      readonly was?: Money;
    };

/** The lines a price opens to, and how each reads. */
export interface ItemizedPrice {
  readonly breakdown: PriceBreakdown;
  readonly describeLine: (line: PriceLine) => PriceLineDescription;
}

/** The lines the bar's price opens to; none when it doesn't open. */
const itemizedPriceOf = (
  price: BookingBarPrice | undefined
): ItemizedPrice | undefined => {
  if (price?.kind === "quoted") return price;
  return price?.kind === "from" ? price.itemized : undefined;
};

/** What and when is booked, and its price. */
export interface BookingBarSummary {
  /** What and when, bold; wraps, never cut. */
  readonly title: string;
  /** The grey line under it, such as the add-ons; one line, truncated. */
  readonly detail?: string;
  /** Keeps the detail's line while the read it comes from resolves. */
  readonly detailLoading?: boolean;
  readonly price: BookingBarPrice;
  /** Keep the same column while the catalog amount resolves. */
  readonly priceMinWidth?: number;
}

/** The screen's one action, under the summary. */
export interface BookingBarAction {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly icon?: IconComponent;
}

/** A finger's travel since it touched the bar, in dp. */
interface SwipeTravel {
  readonly dx: number;
  readonly dy: number;
}

// A finger that moves further than a tap's jitter, mostly up or down, is
// swiping the bar; one that travels this far opens or closes it.
const swipeSlop = 10;
const swipeDistance = 24;

/** Whether a finger's travel is a vertical swipe the bar takes over from a press. */
const claimsSwipe = ({ dx, dy }: SwipeTravel): boolean =>
  Math.abs(dy) > swipeSlop && Math.abs(dy) > Math.abs(dx);

/** What a finished swipe asks for: up opens, down closes, a short or sideways one nothing. */
const swipeIntent = ({ dx, dy }: SwipeTravel): "open" | "close" | undefined => {
  if (Math.abs(dy) <= Math.abs(dx)) return undefined;
  if (dy <= -swipeDistance) return "open";
  if (dy >= swipeDistance) return "close";
  return undefined;
};

// The board's arrow strip, and how far the content under it moves up.
const grabStrip = 20;
const grabOverlap = 6;

// The opened list takes at most this share of the window, then scrolls.
const openListShare = 0.45;

/**
 * The sticky footer of a booking screen: what and when on the left, the
 * price on the right, the screen's one action under them and, under the
 * action, why it is off. A quoted price, or a from-price given its lines,
 * opens to its itemized lines above the summary: tap the summary or the grey arrow, or swipe the bar up;
 * swipe down or tap again to close. The arrow is the accessible toggle.
 * Without a `summary` the bar is the action alone (the Pay step). Toasts
 * rise above the bar.
 */
export function BookingBar({
  summary,
  action,
  reason,
  reasonTone = "info",
  locale,
  initiallyOpen = false,
  contentWidth = "wide",
}: {
  readonly summary?: BookingBarSummary;
  readonly action: BookingBarAction;
  /** Why the action is off, under it; announced when it changes. */
  readonly reason?: string;
  /**
   * How the reason reads: `info` (grey, info icon; why the action is off),
   * `plain` (grey, no icon; a note such as how long the spot is held) or
   * `error` (crimson, alert icon; what to fix before continuing).
   */
  readonly reasonTone?: BookingBarReasonTone;
  readonly locale: AppLocale;
  /** Draws the breakdown open at first; for the gallery and captures. */
  readonly initiallyOpen?: boolean;
  readonly contentWidth?: ContentWidth;
}) {
  const { bottom } = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { availableWidth, fontScale, isWide } = useViewport();
  const column = useContentColumn(contentWidth);
  const width = Math.min(
    Math.max(0, availableWidth - 2 * wideGutter),
    contentColumnWidth[contentWidth]
  );
  const inline = isWide && width / fontScale >= 540;
  const [height, setHeight] = useState(0);
  useToastObstruction(height);
  const reducedMotion = useReducedMotion() !== false;
  const [open, setOpen] = useState(initiallyOpen);
  const itemized = itemizedPriceOf(summary?.price);
  // The breakdown closes when the price stops being itemized.
  if (open && itemized === undefined) setOpen(false);
  const shownOpen = open && itemized !== undefined;

  const toggle = (next: boolean) => {
    if (itemized === undefined || next === shownOpen) return;
    if (!reducedMotion) {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setOpen(next);
  };

  const touchStart = useRef({ x: 0, y: 0 });
  const travel = ({ nativeEvent }: GestureResponderEvent): SwipeTravel => ({
    dx: nativeEvent.pageX - touchStart.current.x,
    dy: nativeEvent.pageY - touchStart.current.y,
  });
  // The arrow and the summary row take a vertical swipe from the presses
  // inside them; the opened list keeps its own scrolling.
  const swipeResponder = {
    onStartShouldSetResponderCapture: ({
      nativeEvent,
    }: GestureResponderEvent) => {
      touchStart.current = { x: nativeEvent.pageX, y: nativeEvent.pageY };
      return false;
    },
    onMoveShouldSetResponderCapture: (event: GestureResponderEvent) =>
      itemized !== undefined && claimsSwipe(travel(event)),
    onResponderTerminationRequest: () => true,
    onResponderRelease: (event: GestureResponderEvent) => {
      const intent = swipeIntent(travel(event));
      if (intent !== undefined) toggle(intent === "open");
    },
  };

  const detailsLabel = shownOpen
    ? m.booking_price_hide_details({}, { locale })
    : m.booking_price_show_details({}, { locale });
  const disclosure =
    itemized === undefined
      ? undefined
      : {
          label: detailsLabel,
          open: shownOpen,
          onPress: () => toggle(!shownOpen),
        };
  const actionButton = (
    <Button
      label={action.label}
      onPress={action.onPress}
      disabled={action.disabled}
      busy={action.busy}
      icon={action.icon}
    />
  );
  const breakdown = itemized !== undefined && shownOpen && (
    // Long lists scroll, so the summary and the action stay on screen.
    <ScrollView
      bounces={false}
      style={{ maxHeight: windowHeight * openListShare }}
    >
      <PriceLines
        breakdown={itemized.breakdown}
        describeLine={itemized.describeLine}
        locale={locale}
        variant="bar"
      />
    </ScrollView>
  );
  const summaryText = summary !== undefined && (
    <View style={styles.what}>
      <Text style={styles.title}>{summary.title}</Text>
      {summary.detailLoading ? (
        <View style={styles.detailPending}>
          <Skeleton width={120} height={styles.detail.lineHeight - 4} />
        </View>
      ) : (
        summary.detail !== undefined &&
        summary.detail !== "" && (
          <Text style={styles.detail}>{summary.detail}</Text>
        )
      )}
    </View>
  );

  return (
    <View
      onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
      style={[
        styles.bar,
        column,
        summary === undefined ? styles.actionOnly : styles.withSummary,
        isWide && [styles.wideBar, { width }],
        shownOpen && styles.open,
        { paddingBottom: space.md + bottom },
      ]}
    >
      {!inline && summary !== undefined && (
        <View style={styles.summaryArea}>
          {disclosure !== undefined && (
            <View {...swipeResponder} style={styles.grabArea}>
              <Pressable
                role="button"
                aria-label={disclosure.label}
                aria-expanded={disclosure.open}
                onPress={disclosure.onPress}
                style={styles.grab}
              >
                <Chevron open={disclosure.open} />
              </Pressable>
            </View>
          )}
          {breakdown}
          <View {...swipeResponder}>
            <Pressable
              // A pointer convenience: the disclosure is the accessible toggle.
              accessible={false}
              focusable={false}
              disabled={itemized === undefined}
              onPress={() => toggle(!shownOpen)}
              style={styles.summary}
            >
              {summaryText}
              <BarPrice
                price={summary.price}
                minWidth={summary.priceMinWidth}
                locale={locale}
              />
            </Pressable>
          </View>
        </View>
      )}
      {inline && breakdown}
      {inline ? (
        <View style={styles.inline}>
          {summary === undefined ? (
            <View style={styles.what}>
              <Reason reason={reason} tone={reasonTone} alignStart />
            </View>
          ) : (
            <View {...swipeResponder} style={styles.inlineSummary}>
              {summaryText}
              <BarPrice
                price={summary.price}
                minWidth={summary.priceMinWidth}
                locale={locale}
                inline
                disclosure={disclosure}
              />
            </View>
          )}
          <View style={styles.inlineAction}>{actionButton}</View>
        </View>
      ) : (
        actionButton
      )}
      {(!inline || summary !== undefined) && (
        <Reason reason={reason} tone={reasonTone} alignStart={isWide} />
      )}
    </View>
  );
}

/** The grey arrow: up while closed, down while open. Drawn at the board's 22, hidden as the toggle names itself. */
function Chevron({ open }: { readonly open: boolean }) {
  return (
    <Icon
      icon={open ? ChevronDown : ChevronUp}
      size={22}
      color={color.grabArrow}
    />
  );
}

/** What the price column shows: the amount, a struck earlier one and a unit. */
const pricedColumn = (
  price: BookingBarPrice
): { amount: Money; was?: Money; unit?: string } | undefined => {
  switch (price.kind) {
    case "from":
      return {
        amount: price.amount,
        was: price.was,
        ...(price.unit !== undefined && { unit: price.unit }),
      };
    case "quoted":
      return { amount: price.breakdown.total, was: price.was };
    default:
      return undefined;
  }
};

/**
 * The price column, centred against the summary: struck earlier price,
 * total, unit. "Updating price…" is announced from a status region that stays
 * mounted while the placeholder occupies the total’s space.
 */
function BarPrice({
  minWidth,
  price,
  locale,
  disclosure,
  inline = false,
}: {
  readonly minWidth?: number;
  readonly inline?: boolean;
  readonly price: BookingBarPrice;
  readonly locale: AppLocale;
  readonly disclosure?: {
    readonly label: string;
    readonly open: boolean;
    readonly onPress: () => void;
  };
}) {
  const updating =
    price.kind === "updating"
      ? m.booking_price_updating({}, { locale })
      : undefined;
  useLiveRegionAnnouncement(updating, "polite");
  const priced = pricedColumn(price);
  const amount =
    priced === undefined ? undefined : formatMoney(priced.amount, locale);
  const total = m.booking_review_total({}, { locale });
  const priceText =
    priced === undefined ? null : (
      <>
        {priced.was !== undefined && <Was was={priced.was} locale={locale} />}
        <Text numeric style={styles.total}>
          {amount}
        </Text>
        {priced.unit !== undefined && (
          <Text style={styles.unit}>{priced.unit}</Text>
        )}
      </>
    );
  return (
    <>
      <View
        role="status"
        aria-live="polite"
        accessibilityLiveRegion="polite"
        style={idleLiveRegionLayout}
      >
        <Text>{updating ?? ""}</Text>
      </View>
      {updating !== undefined && (
        <Skeleton width={96} height={styles.total.lineHeight} />
      )}
      {price.kind === "loading-rate" && (
        <View style={[styles.price, { minWidth }]}>
          {inline && price.itemized && <Skeleton width={56} height={22} />}
          <Skeleton width={minWidth ?? 96} height={styles.total.lineHeight} />
          {price.unit && <Text style={styles.unit}>{price.unit}</Text>}
        </View>
      )}
      {priced !== undefined &&
        (disclosure === undefined ? (
          <View style={[styles.price, { minWidth }]}>{priceText}</View>
        ) : (
          <Pressable
            role="button"
            aria-label={[
              disclosure.label,
              `${total}: ${amount}`,
              priced.unit,
              priced.was === undefined
                ? undefined
                : wasPriceLabel(priced.was, locale),
            ]
              .filter(Boolean)
              .join(", ")}
            aria-expanded={disclosure.open}
            onPress={disclosure.onPress}
            style={[styles.price, styles.totalDisclosure, { minWidth }]}
          >
            <View style={styles.totalLabel}>
              <Text variant="hint" tone="muted">
                {total}
              </Text>
              <Chevron open={disclosure.open} />
            </View>
            {priceText}
          </Pressable>
        ))}
    </>
  );
}

function Was({
  was,
  locale,
}: {
  readonly was: Money;
  readonly locale: AppLocale;
}) {
  return (
    <Text numeric aria-label={wasPriceLabel(was, locale)} style={styles.was}>
      {formatMoney(was, locale)}
    </Text>
  );
}

/** How the line under the action reads; see `BookingBar`'s `reasonTone`. */
export type BookingBarReasonTone = "info" | "plain" | "error";

const reasonIcon = { info: Info, plain: undefined, error: CircleAlert };

/** The line under the action (`.bk-why`), in a live region that stays mounted. */
function Reason({
  reason,
  tone,
  alignStart = false,
}: {
  readonly reason: string | undefined;
  readonly tone: BookingBarReasonTone;
  readonly alignStart?: boolean;
}) {
  const icon = reasonIcon[tone];
  const ink = tone === "error" ? color.dangerInk : color.ink2;
  const shown = reason !== undefined && reason !== "";
  useLiveRegionAnnouncement(shown ? reason : undefined, "polite");
  return (
    <View
      role="status"
      aria-live="polite"
      accessibilityLiveRegion="polite"
      style={
        shown
          ? [styles.reason, alignStart && styles.reasonStart]
          : idleLiveRegionLayout
      }
    >
      {shown && icon && <Icon icon={icon} size={16} color={ink} />}
      <Text
        style={[
          styles.reasonText,
          alignStart && styles.reasonTextStart,
          tone === "error" && styles.reasonError,
        ]}
      >
        {shown ? reason : ""}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  // `.ft.bk-bar`: white, a hairline on top, 10 between its parts.
  bar: {
    backgroundColor: color.surface,
    borderTopColor: color.line,
    borderTopWidth: 1,
    gap: 10,
    paddingHorizontal: space.gutter,
  },
  withSummary: { paddingTop: space.xs },
  actionOnly: { paddingTop: space.md },
  wideBar: {
    borderColor: color.line,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
  },
  open: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    boxShadow: "0 -12px 28px -12px rgba(0, 2, 79, 0.35)",
  },
  inline: { flexDirection: "row", alignItems: "center", gap: space.lg },
  inlineSummary: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.lg,
  },
  inlineAction: { minWidth: "30%", maxWidth: "42%" },
  summaryArea: { gap: 10 },
  totalDisclosure: { minHeight: touchTarget, justifyContent: "center" },
  totalLabel: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xxs,
  },
  // The arrow sits in the board's 20-tall strip on the bar's top edge, but
  // its target is a full 48 tall and spans the bar. The target overlaps the
  // summary (which toggles too) or the list's top, and sits above them, so
  // the summary starts where the board's strip ends (20 − 6 + the gap).
  grabArea: { marginBottom: grabStrip - grabOverlap - touchTarget, zIndex: 1 },
  grab: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "flex-start",
  },
  summary: {
    alignItems: "center",
    flexDirection: "row",
    gap: space.md,
    justifyContent: "space-between",
  },
  what: { flex: 1, minWidth: 0 },
  title: { ...typeScale.subhead, color: color.navy },
  detail: { ...typeScale.hint, color: color.ink2 },
  detailPending: {
    height: typeScale.hint.lineHeight,
    justifyContent: "center",
  },
  price: { alignItems: "flex-end", flexShrink: 0 },
  was: {
    ...typeScale.hint,
    color: color.ink2,
    lineHeight: 16,
    textDecorationLine: "line-through",
  },
  total: {
    ...typeScale.titleLarge,
    color: color.navy,
    fontSize: 22,
    lineHeight: 26,
  },
  unit: { ...typeScale.hint, color: color.ink2, fontSize: 12, lineHeight: 16 },
  reason: {
    alignItems: "center",
    flexDirection: "row",
    gap: 6,
    justifyContent: "center",
  },
  reasonStart: { justifyContent: "flex-start" },
  reasonText: {
    ...typeScale.hint,
    color: color.ink2,
    flexShrink: 1,
    textAlign: "center",
  },
  reasonTextStart: { textAlign: "left" },
  // Board 31: the details step's "Fix 2 fields" note, danger ink at 500.
  reasonError: { ...typeScale.hintStrong, color: color.dangerInk },
});
