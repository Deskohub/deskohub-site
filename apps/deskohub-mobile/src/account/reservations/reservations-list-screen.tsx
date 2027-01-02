import type {
  CustomerHeldUnlimitedPass,
  CustomerInvitedReservation,
  CustomerReservationOrderId,
} from "@deskohub/workspace-customer-api";
import {
  useAtom,
  useAtomMount,
  useAtomRefresh,
  useAtomValue,
} from "@effect/atom-react";
import { DateTime, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useIsFocused, useRouter } from "expo-router";
import CalendarDays from "lucide-react-native/icons/calendar-days";
import CalendarPlus from "lucide-react-native/icons/calendar-plus";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import History from "lucide-react-native/icons/history";
import Hourglass from "lucide-react-native/icons/hourglass";
import KeyRound from "lucide-react-native/icons/key-round";
import Mail from "lucide-react-native/icons/mail";
import {
  createContext,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useContext,
  useEffect,
  useState,
} from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { orderStatusHref } from "../../booking/booking-routes";
import {
  bookingOfferingsAtom,
  teamTableOfferingsAtom,
} from "../../booking/data/booking-queries";
import { bookingClockAtom } from "../../booking/family/booking-clock";
import { unneededReadAtom } from "../../booking/family/booking-family-atoms";
import {
  includesDay,
  SpaceCalendar,
  spaceDates,
} from "../../booking/family/space-cards";
import { spaceCards } from "../../booking/family/space-chooser";
import {
  type PragueDate,
  pragueToday,
} from "../../booking/selection/prague-date";
import { MonthCalendarSkeleton } from "../../booking/ui/month-calendar";
import { AsyncView, viewErrorOf } from "../../customer-api/async-view";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import {
  type CustomerRequestFailure,
  isUnreachableViewError,
} from "../../customer-api/customer-view-error";
import { sharedViewErrorMessage } from "../../customer-api/customer-view-error-message";
import type { AppLocale } from "../../i18n/app-locale";
import { formatInstant } from "../../i18n/date-time-format";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { passFeatureClosed } from "../../passes/pass-read-state";
import { heldPassesAtom, passCatalogAtom } from "../../passes/pass-reads";
import { UnlimitedPeriodItem } from "../../passes/unlimited-period-item";
import { Badge } from "../../ui/badge";
import { Card } from "../../ui/card";
import { Button } from "../../ui/controls";
import { EmptyState } from "../../ui/empty-state";
import { FocusedStatusBar } from "../../ui/focused-status-bar";
import { Icon } from "../../ui/icon";
import { ListGroup, SectionHeader } from "../../ui/list";
import { Masthead } from "../../ui/masthead";
import { Notice } from "../../ui/notice";
import { ScrollScreen, StickyFooterGroup } from "../../ui/scroll-screen";
import { Skeleton, SkeletonGroup, SkeletonSlot } from "../../ui/skeleton";
import { SplitPane } from "../../ui/split-pane";
import { Text } from "../../ui/text";
import { useToast, useToastObstruction } from "../../ui/toast";
import { brandText, color, radius, space } from "../../ui/tokens";
import { useContentColumn, useViewport } from "../../ui/viewport";
import { WorkspaceBrand } from "../../ui/workspace-brand";
import {
  type AccountNotice,
  type ReservationsAccess,
  reservationsAccess,
  tabGate,
} from "../account-gating";
import { TabGateCard } from "../tab-gate-card";
import { AccessPinButton } from "./access-pin-button";
import { accessPinGroups } from "./access-pin-groups";
import { useAccessPinView } from "./access-pin-view";
import { copyAccessCodeAtom } from "./access-screen-state";
import { bookingEntryEnabled } from "./booking-entry";
import {
  BookingTicket,
  BookingTicketSkeleton,
  DateTile,
  DateTilePlaceholder,
} from "./booking-ticket";
import { countdownText, ticketBadge } from "./booking-ticket-text";
import { establishmentAtom, establishmentPlace } from "./establishment";
import {
  invitedReservationsAtom,
  invitedReservationView,
} from "./invited-reservations";
import {
  OrderStatusScreen,
  ReservationPaneHeading,
} from "./order-status-screen";
import { PastSavingsFooter } from "./past-savings-footer";
import { PinOfflineNote } from "./pin-offline-note";
import { useRefreshReservationsOnReturn } from "./refresh-on-return";
import {
  type NextAccess,
  nextReservationView,
  type ReservationGroups,
  type ReservationListRow,
  reservationRowView,
  reservationStatusTarget,
} from "./reservation-list-model";
import {
  type ReservationsList,
  reservationHistoryAtom,
  reservationsListAtom,
  savedReservationsAtom,
  savedReservationsBeforeAccountAtom,
} from "./reservations-list-state";
import { showsSavingsOffer } from "./savings-offer";
import { rowOffersWithdrawal } from "./withdrawal-eligibility";
import { WithdrawalLink } from "./withdrawal-link";

/** How many past bookings show before "Show all". */
export const pastPreviewCount = 2;

const gateNotice: Record<AccountNotice, (locale: AppLocale) => string> = {
  "completion-required": (locale) =>
    m.account_notice_completion_required({}, { locale }),
  "support-required": (locale) =>
    m.account_notice_support_required({}, { locale }),
  unavailable: (locale) => m.account_notice_unavailable({}, { locale }),
  "deletion-pending": (locale) =>
    m.account_notice_deletion_pending({}, { locale }),
};

const gateNoticeOf = (access: ReservationsAccess): AccountNotice | undefined =>
  ({
    available: undefined,
    "completion-required": "completion-required" as const,
    unavailable: access.kind === "unavailable" ? access.notice : undefined,
  })[access.kind];

/** Opens a reservation's booking view. */
const useOpenReservation = () => {
  const router = useRouter();
  return (orderId: CustomerReservationOrderId) =>
    router.push(orderStatusHref(orderId));
};

interface ReservationListSelection {
  readonly orderId: CustomerReservationOrderId | undefined;
  readonly onSelect: (orderId: CustomerReservationOrderId) => void;
}

export type ReservationFilter = "upcoming" | "invited" | "history";

const SelectionContext = createContext<ReservationListSelection | undefined>(
  undefined
);

const PastReservationsExpansion = createContext<
  readonly [boolean, Dispatch<SetStateAction<boolean>>] | undefined
>(undefined);
const ReservationsFilterState = createContext<
  | readonly [ReservationFilter, Dispatch<SetStateAction<ReservationFilter>>]
  | undefined
>(undefined);

/** Shares list selection with the booking details in this stack. */
export function ReservationsListStateProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const expansion = useState(false);
  const filter = useState<ReservationFilter>("upcoming");
  return (
    <PastReservationsExpansion value={expansion}>
      <ReservationsFilterState value={filter}>
        {children}
      </ReservationsFilterState>
    </PastReservationsExpansion>
  );
}

function ReservationsTabPanes({
  list,
  detail,
}: {
  readonly list: ReactNode;
  readonly detail?: ReactNode;
}) {
  const { isExpanded } = useViewport();
  return (
    <SplitPane list={list} collapsed="list">
      {detail ?? (isExpanded && <FocusedStatusBar style="dark" />)}
    </SplitPane>
  );
}

/** The tab root's masthead. */
function ReservationsMasthead({ inPane }: { readonly inPane: boolean }) {
  const locale = useAppLocale();
  const { top } = useSafeAreaInsets();
  const column = useContentColumn();
  const title = m.account_section_reservations({}, { locale });
  return inPane ? (
    <View style={[styles.paneMasthead, { paddingTop: top + space.md }]}>
      <View style={column}>
        <WorkspaceBrand />
        <Text variant="display" tone="inverse" role="heading">
          {title}
        </Text>
      </View>
    </View>
  ) : (
    <Masthead title={title} branded />
  );
}

/**
 * The tab's screen: the masthead over its content, pull to refresh, and the
 * orders the account is invited to under whatever the content shows, read
 * on their own: a gate, a failed history or a loading one never hides them.
 */
function ReservationsScreen({
  refreshing,
  onRefresh,
  inPane = false,
  invitations = "all",
  children,
}: {
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly inPane?: boolean;
  readonly invitations?: "all" | "current" | "none";
  readonly children: ReactNode;
}) {
  const refreshInvited = useAtomRefresh(invitedReservationsAtom);
  return (
    <ScrollScreen
      masthead={<ReservationsMasthead inPane={inPane} />}
      refreshing={refreshing}
      onRefresh={() => {
        onRefresh();
        refreshInvited();
      }}
    >
      {children}
      {invitations !== "none" && (
        <InvitedReservations currentOnly={invitations === "current"} />
      )}
    </ScrollScreen>
  );
}

/**
 * The Reservations tab: the next booking as its ticket, then the later and
 * past ones (GET /reservations), gated by the account's state. Saved
 * reservations show at once while the list loads, and stay when it can't;
 * they also show while the account itself can't be read (offline at launch).
 */
export function ReservationsListScreen({
  selection,
}: {
  readonly selection?: ReservationListSelection;
} = {}) {
  // Read once for the screen, whichever of the views below shows it.
  useAtomMount(savedReservationsAtom);
  const account = useAtomValue(accountAtom);
  return (
    <>
      {Option.match(
        Option.map(AsyncResult.value(account), reservationsAccess),
        {
          onNone: () => <ReservationsBeforeAccount selection={selection} />,
          onSome: (access) =>
            access.kind === "available" ? (
              <ReservationsHistory selection={selection} />
            ) : (
              <ReservationsGate
                access={access}
                inDetailRoute={selection !== undefined}
              />
            ),
        }
      )}
    </>
  );
}

/** When the account may not see reservations. */
export function ReservationsGate({
  access,
  inDetailRoute,
}: {
  readonly access: ReservationsAccess;
  readonly inDetailRoute: boolean;
}) {
  const locale = useAppLocale();
  const { isExpanded } = useViewport();
  const account = useAtomValue(accountAtom);
  const refresh = useAtomRefresh(accountAtom);
  // A gate card says it all; other states keep their notice.
  const gate = tabGate("reservations", access);
  const shownNotice = gate === undefined ? gateNoticeOf(access) : undefined;
  const notice =
    shownNotice === undefined ? undefined : gateNotice[shownNotice](locale);
  const list = (
    <ReservationsScreen
      refreshing={account.waiting && !AsyncResult.isInitial(account)}
      onRefresh={refresh}
      inPane={isExpanded}
    >
      {/* Kept mounted so assistive tech announces each change. */}
      <Notice tone="info" message={notice} />
      <AsyncView
        result={account}
        onRetry={refresh}
        errorTitle={m.reservations_load_failed_title({}, { locale })}
        loading={
          <SkeletonGroup label={m.account_loading({}, { locale })}>
            <Card padding="none">
              <View style={styles.gateSkeleton}>
                <Skeleton width={64} height={64} radius={32} />
                <Skeleton width="58%" height={22} />
                <Skeleton width="88%" height={16} />
                <Skeleton width="100%" height={48} radius={24} />
              </View>
            </Card>
          </SkeletonGroup>
        }
      >
        {() => gate !== undefined && <TabGateCard gate={gate} />}
      </AsyncView>
    </ReservationsScreen>
  );
  return inDetailRoute ? (
    list
  ) : (
    <ReservationsTabPanes
      list={list}
      detail={
        isExpanded && AsyncResult.isInitial(account) ? (
          <ReservationDetailLoading />
        ) : undefined
      }
    />
  );
}

function ReservationDetailLoading() {
  const locale = useAppLocale();
  return (
    <>
      <ReservationPaneHeading />
      <ScrollScreen>
        <BookingTicketSkeleton
          label={m.account_loading({}, { locale })}
          stub="button"
        />
      </ScrollScreen>
    </>
  );
}

/** Before the account is read: the saved reservations, if any. */
function ReservationsBeforeAccount({
  selection,
}: {
  readonly selection: ReservationListSelection | undefined;
}) {
  useRefreshReservationsOnReturn(false);
  return (
    <ReservationsListView
      result={useAtomValue(savedReservationsBeforeAccountAtom)}
      onRefresh={useAtomRefresh(accountAtom)}
      selection={selection}
    />
  );
}

/** The account may see reservations: the list, saved then fresh. */
function ReservationsHistory({
  selection,
}: {
  readonly selection: ReservationListSelection | undefined;
}) {
  useRefreshReservationsOnReturn(true);
  return (
    <ReservationsListView
      result={useAtomValue(reservationsListAtom)}
      onRefresh={useAtomRefresh(reservationHistoryAtom)}
      selection={selection}
      showPreferred
    />
  );
}

function ReservationRowsSkeleton() {
  return (
    <ListGroup>
      {[0, 1].map((row) => (
        <View key={row} style={styles.row}>
          <Skeleton width={52} height={58} radius={14} />
          <View style={[styles.rowText, styles.skeletonText]}>
            <Skeleton width="56%" height={14} radius={7} />
            <Skeleton width="42%" height={10} radius={5} />
          </View>
        </View>
      ))}
    </ListGroup>
  );
}

function ReservationsListSkeleton() {
  const locale = useAppLocale();
  return (
    <View style={styles.stack}>
      <BookingTicketSkeleton
        label={m.account_loading({}, { locale })}
        stub="row"
      />
      <SkeletonGroup label={m.account_loading({}, { locale })}>
        <View style={styles.sectionSkeleton}>
          <Skeleton width={64} height={12} radius={6} />
        </View>
        <ReservationRowsSkeleton />
      </SkeletonGroup>
    </View>
  );
}

function ReservationsListView<E extends CustomerRequestFailure>({
  result: list,
  onRefresh: refresh,
  selection,
  showPreferred = false,
}: {
  readonly result: AsyncResult.AsyncResult<ReservationsList, E>;
  readonly onRefresh: () => void;
  readonly selection: ReservationListSelection | undefined;
  readonly showPreferred?: boolean;
}) {
  const locale = useAppLocale();
  const { isExpanded } = useViewport();
  const open = useOpenReservation();
  const localFilter = useState<ReservationFilter>("upcoming");
  const filterState = useContext(ReservationsFilterState) ?? localFilter;
  const [filter, setFilter] = filterState;
  const value = AsyncResult.value(list);
  const passReads = useReservationPasses(showPreferred);
  const refreshAll = () => {
    refresh();
    passReads.refresh();
  };
  // Once shown, retain the featured order through resizing and list refreshes.
  // null records that the customer returned from a missing preview.
  const [preview, setPreview] = useState<CustomerReservationOrderId | null>();
  if (
    showPreferred &&
    selection === undefined &&
    isExpanded &&
    preview === undefined
  ) {
    const featured = Option.flatMap(value, ({ groups }) =>
      Option.flatMap(groups.featured, reservationStatusTarget)
    );
    if (Option.isSome(featured)) setPreview(featured.value);
  }
  const previewOrderId = preview ?? undefined;
  const listSelection =
    selection ??
    (isExpanded ? { orderId: previewOrderId, onSelect: open } : undefined);
  const savedAt = Option.flatMap(value, (shown) => shown.savedAt);
  // The saved list's own notice says why it isn't fresh; a failed refresh
  // under it needs no second one.
  const savedBecause =
    Option.isSome(savedAt) && AsyncResult.isFailure(list)
      ? sharedViewErrorMessage(viewErrorOf(list.cause), locale)
      : undefined;
  const unreachable =
    AsyncResult.isFailure(list) &&
    isUnreachableViewError(viewErrorOf(list.cause));
  const shown = Option.match(value, {
    onSome: (value) =>
      Option.isSome(value.savedAt) && AsyncResult.isFailure(list)
        ? AsyncResult.success<ReservationsList, E>(value, {
            waiting: list.waiting,
          })
        : list,
    onNone: () => list,
  });
  const content = (
    <SelectionContext value={listSelection}>
      <ReservationsScreen
        refreshing={
          (list.waiting && !AsyncResult.isInitial(list)) || passReads.refreshing
        }
        onRefresh={refreshAll}
        inPane={listSelection !== undefined}
        invitations={filter === "upcoming" ? "current" : "none"}
      >
        <ReservationsFilterTabs selected={filter} onSelect={setFilter} />
        {filter === "invited" ? (
          <InvitedReservations standalone />
        ) : (
          <AsyncView
            result={shown}
            onRetry={refreshAll}
            errorTitle={m.reservations_load_failed_title({}, { locale })}
            loading={<ReservationsListSkeleton />}
          >
            {({ groups }) => (
              <ReservationGroupsView
                groups={groups}
                passes={passReads}
                filter={filter}
                fresh={Option.isNone(savedAt)}
                unreachable={unreachable}
                onCheckAgain={refreshAll}
                // The list from the device, with when it was saved.
                savedNotice={
                  <Notice
                    tone="info"
                    message={Option.getOrUndefined(
                      Option.map(savedAt, (time) =>
                        [
                          m.reservations_last_updated(
                            { time: formatInstant(time, locale, "date-time") },
                            { locale }
                          ),
                          ...(savedBecause === undefined ? [] : [savedBecause]),
                        ].join(" ")
                      )
                    )}
                    action={
                      savedBecause === undefined
                        ? undefined
                        : {
                            label: m.account_retry({}, { locale }),
                            onPress: refreshAll,
                          }
                    }
                  />
                }
              />
            )}
          </AsyncView>
        )}
      </ReservationsScreen>
    </SelectionContext>
  );
  if (selection !== undefined) return content;
  let detail: ReactNode;
  if (previewOrderId !== undefined) {
    detail = (
      <OrderStatusScreen
        orderId={previewOrderId}
        visit="normal"
        active={isExpanded}
        heading={isExpanded ? <ReservationPaneHeading /> : undefined}
        onMissingReturn={() => {
          setPreview(null);
          refresh();
        }}
      />
    );
  } else if (isExpanded && AsyncResult.isInitial(list)) {
    detail = <ReservationDetailLoading />;
  }
  return <ReservationsTabPanes list={content} detail={detail} />;
}

function BookButton({
  disabled = false,
  date,
}: {
  readonly disabled?: boolean;
  readonly date?: PragueDate | undefined;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  return bookingEntryEnabled ? (
    <Button
      icon={CalendarPlus}
      disabled={disabled}
      label={m.reservations_book({}, { locale })}
      onPress={() =>
        router.push(date ? { pathname: "/book", params: { date } } : "/book")
      }
    />
  ) : null;
}

/** Switch between future, invited and past bookings. */
function ReservationsFilterTabs({
  selected,
  onSelect,
}: {
  readonly selected: ReservationFilter;
  readonly onSelect: (filter: ReservationFilter) => void;
}) {
  const locale = useAppLocale();
  const options = [
    {
      value: "upcoming" as const,
      label: m.reservations_filter_upcoming({}, { locale }),
      icon: CalendarDays,
    },
    {
      value: "invited" as const,
      label: m.reservations_section_invited({}, { locale }),
      icon: Mail,
    },
    {
      value: "history" as const,
      label: m.reservations_filter_history({}, { locale }),
      icon: History,
    },
  ];
  return (
    <View
      role="tablist"
      aria-label={m.reservations_filter_label({}, { locale })}
      style={styles.filters}
    >
      {options.map(({ value, label, icon }) => {
        const active = selected === value;
        return (
          <Pressable
            key={value}
            role="tab"
            aria-selected={active}
            onPress={() => onSelect(value)}
            style={({ pressed }) => [
              styles.filterTab,
              active && styles.filterTabActive,
              pressed && !active && styles.pressed,
            ]}
          >
            <Icon
              icon={icon}
              size={18}
              color={active ? color.action : color.ink2}
            />
            <Text
              variant="bodySmall"
              style={[styles.filterLabel, active && styles.filterLabelActive]}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Whether an Entry pack paid for the row's visit. */
const isPackPaid = (row: ReservationListRow): boolean =>
  row.settlement === "entry-pack";

function EntryPackBadge() {
  const locale = useAppLocale();
  return (
    <View style={styles.packBadge}>
      <Badge tone="info" label={m.passes_paid_with_pack({}, { locale })} />
    </View>
  );
}

export function useReservationPasses(enabled: boolean) {
  const locale = useAppLocale();
  const catalogAtom = enabled ? passCatalogAtom : unneededReadAtom;
  const catalog = useAtomValue(catalogAtom);
  const refreshCatalog = useAtomRefresh(catalogAtom);
  const passesReleased = AsyncResult.isSuccess(catalog);
  const listAtom = passesReleased ? heldPassesAtom(locale) : unneededReadAtom;
  const list = useAtomValue(listAtom);
  const refreshList = useAtomRefresh(listAtom);
  const held = AsyncResult.isSuccess(list) ? list.value.held : undefined;
  const unlimited = (held ?? []).filter((pass) => pass.kind === "unlimited");
  return {
    // Read only while the pass rollout is open.
    held: passesReleased ? held : undefined,
    unlimited,
    initial:
      enabled &&
      (AsyncResult.isInitial(catalog) ||
        (passesReleased && AsyncResult.isInitial(list))),
    failed:
      (AsyncResult.isFailure(catalog) && !passFeatureClosed(catalog)) ||
      (AsyncResult.isFailure(list) && !passFeatureClosed(list)),
    refreshing: list.waiting && !AsyncResult.isInitial(list),
    refresh: () => {
      refreshCatalog();
      refreshList();
    },
  };
}

export function ReservationGroupsView({
  groups,
  onCheckAgain,
  savedNotice,
  passes,
  filter,
  fresh,
  unreachable,
}: {
  readonly groups: ReservationGroups;
  /** Reads the list again, for a booking still being confirmed. */
  readonly onCheckAgain: () => void;
  readonly savedNotice: ReactNode;
  readonly passes: ReturnType<typeof useReservationPasses>;
  readonly filter: ReservationFilter;
  /** Whether the Workspace's list shows, not the one saved on this device. */
  readonly fresh: boolean;
  /** The server didn't answer, so the saved list shows. */
  readonly unreachable: boolean;
}) {
  const locale = useAppLocale();
  const selection = useContext(SelectionContext);
  const hasInvitations = Option.exists(
    AsyncResult.value(useAtomValue(invitedReservationsAtom)),
    (list) => list.current.length > 0
  );
  const unlimited = passes.unlimited.filter(
    (pass) => pass.status === "active" || pass.status === "upcoming"
  );
  const ended = passes.unlimited.filter(
    (pass) => pass.status === "ended" || pass.status === "expired"
  );
  const passNotice = passes.failed && (
    <View>
      <Notice tone="error" message={m.passes_load_failed({}, { locale })} />
      <Button
        variant="text"
        label={m.account_retry({}, { locale })}
        disabled={passes.refreshing}
        onPress={passes.refresh}
      />
    </View>
  );
  const later = [...groups.moreCurrent, ...groups.undated];
  const shownRows =
    filter === "history"
      ? groups.past
      : [...Option.toArray(groups.featured), ...later];
  const confirming = shownRows.some((row) => row.confirming);
  const confirmingNotice = (
    <Notice
      tone="info"
      message={
        confirming
          ? m.reservations_payment_confirming({}, { locale })
          : undefined
      }
      action={
        confirming
          ? {
              label: m.reservations_check_again({}, { locale }),
              onPress: onCheckAgain,
            }
          : undefined
      }
    />
  );
  if (filter === "history") {
    return (
      <View style={styles.stack}>
        {passNotice}
        {confirmingNotice}
        {groups.past.length === 0 && ended.length === 0 ? (
          <Card>
            <EmptyState
              icon={History}
              title={m.reservations_none_past({}, { locale })}
            />
          </Card>
        ) : (
          <PastReservations
            rows={groups.past}
            passes={ended}
            savings={
              fresh &&
              showsSavingsOffer({ past: groups.past, held: passes.held })
            }
            showAll
            showHeading={false}
          />
        )}
        {savedNotice}
      </View>
    );
  }
  if (
    !hasInvitations &&
    groups.empty &&
    unlimited.length === 0 &&
    ended.length === 0
  ) {
    return (
      <View style={styles.stack}>
        {passNotice}
        {passes.initial && <BookingPromptSkeleton />}
        {!passes.initial && !passes.failed && (
          <NothingUpcoming
            compact={!fresh || !bookingEntryEnabled}
            title={m.reservations_none_yet({}, { locale })}
          />
        )}
        {savedNotice}
      </View>
    );
  }
  return (
    <View style={styles.stack}>
      {passNotice}
      {confirmingNotice}
      {unlimited.map((pass) => (
        <UnlimitedPeriodItem key={pass.passId} pass={pass} />
      ))}
      {Option.match(groups.featured, {
        onSome: (row) =>
          selection === undefined ? (
            <NextReservation
              row={row}
              fresh={fresh}
              unreachable={unreachable}
            />
          ) : (
            <View style={styles.group}>
              <ReservationRow row={row} place="later" featured />
            </View>
          ),
        onNone: () =>
          !hasInvitations && unlimited.length === 0 ? (
            <NothingUpcoming
              compact={later.length > 0 || !fresh || !bookingEntryEnabled}
              title={m.reservations_nothing_upcoming({}, { locale })}
            />
          ) : undefined,
      })}
      {savedNotice}
      {later.length > 0 && (
        <View>
          <SectionHeader
            title={m.reservations_section_coming_up({}, { locale })}
          />
          <ReservationRows rows={later} place="later" />
        </View>
      )}
    </View>
  );
}

/** Standalone invitations own their loading, empty and retry states. */
export function InvitedReservations({
  currentOnly = false,
  standalone = false,
}: {
  readonly currentOnly?: boolean;
  readonly standalone?: boolean;
} = {}) {
  const locale = useAppLocale();
  const result = useAtomValue(invitedReservationsAtom);
  const retry = useAtomRefresh(invitedReservationsAtom);
  if (standalone)
    return (
      <AsyncView
        result={result}
        onRetry={retry}
        errorTitle={m.reservations_load_failed_title({}, { locale })}
        loading={
          <SkeletonGroup label={m.account_loading({}, { locale })}>
            <ReservationRowsSkeleton />
          </SkeletonGroup>
        }
      >
        {({ current, past }) => (
          <InvitationRows reservations={[...current, ...past]} standalone />
        )}
      </AsyncView>
    );
  const invited = Option.getOrUndefined(AsyncResult.value(result));
  if (!invited) return null;
  return (
    <InvitationRows
      reservations={
        currentOnly ? invited.current : [...invited.current, ...invited.past]
      }
    />
  );
}

function InvitationRows({
  reservations,
  standalone = false,
}: {
  readonly reservations: ReadonlyArray<CustomerInvitedReservation>;
  readonly standalone?: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  if (reservations.length === 0) {
    return standalone ? (
      <Card>
        <EmptyState
          icon={Mail}
          title={m.reservations_none_invited({}, { locale })}
        />
      </Card>
    ) : null;
  }
  return (
    <View style={!standalone && styles.invited}>
      {!standalone && (
        <SectionHeader title={m.reservations_section_invited({}, { locale })} />
      )}
      <View style={styles.group}>
        {reservations.map((reservation, index) => {
          const view = invitedReservationView(reservation, locale);
          return (
            <Pressable
              key={view.orderId}
              role="link"
              onPress={() =>
                router.push({
                  pathname: "/reservations/[orderId]/access",
                  params: { orderId: view.orderId },
                })
              }
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              {index > 0 && <View aria-hidden style={styles.divider} />}
              {Option.match(view.date, {
                onSome: (parts) => (
                  <DateTile parts={parts} tone="soft" compact />
                ),
                onNone: () => <DateTilePlaceholder />,
              })}
              <View style={styles.rowText}>
                <Text variant="bodyStrong">{view.title}</Text>
                <Text variant="bodySmall">{view.detail}</Text>
                {reservation.status === "cancelled" && (
                  <View style={styles.invitedBadge}>
                    <Badge
                      label={m.reservationStatusCancelled({}, { locale })}
                      tone="neutral"
                    />
                  </View>
                )}
              </View>
              <Icon icon={ChevronRight} size={20} color={color.ink3} />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function BookingPromptSkeleton() {
  const locale = useAppLocale();
  return (
    <SkeletonGroup label={m.account_loading({}, { locale })}>
      <Card>
        <View style={styles.compactPrompt}>
          <SkeletonSlot width="60%">
            <Text variant="title" role="heading" style={styles.nothingTitle}>
              {m.reservations_none_yet({}, { locale })}
            </Text>
          </SkeletonSlot>
          <Text variant="bodySmall" tone="muted" style={styles.nothingTitle}>
            {m.booking_browse_date_label({}, { locale })}
          </Text>
          <MonthCalendarSkeleton
            locale={locale}
            label={m.account_loading({}, { locale })}
          />
          {bookingEntryEnabled && (
            <SkeletonSlot radius={radius.pill}>
              <BookButton disabled />
            </SkeletonSlot>
          )}
        </View>
      </Card>
    </SkeletonGroup>
  );
}

/** No booking ahead: Book is the one action. */
function NothingUpcoming({
  title,
  compact = false,
}: {
  readonly title: string;
  readonly compact?: boolean;
}) {
  if (compact)
    return (
      <Card>
        <View style={styles.compactPrompt}>
          <Text variant="headline" role="heading">
            {title}
          </Text>
          <BookButton />
        </View>
      </Card>
    );
  return <PlanVisit title={title} />;
}

function PlanVisit({ title }: { readonly title: string }) {
  const locale = useAppLocale();
  const catalog = useAtomValue(bookingOfferingsAtom(locale));
  const team = useAtomValue(teamTableOfferingsAtom(locale));
  const today = pragueToday(useAtomValue(bookingClockAtom));
  const [chosen, select] = useState<PragueDate>();
  const dates = AsyncResult.isSuccess(catalog)
    ? spaceDates(
        today,
        spaceCards(catalog.value.offerings),
        AsyncResult.isSuccess(team) ? team.value : undefined
      )
    : undefined;
  const date = chosen && includesDay(dates, chosen) ? chosen : undefined;
  return (
    <Card>
      <View style={styles.compactPrompt}>
        <Text variant="title" role="heading" style={styles.nothingTitle}>
          {title}
        </Text>
        {(AsyncResult.isInitial(catalog) || dates) && (
          <Text variant="bodySmall" tone="muted" style={styles.nothingTitle}>
            {m.booking_browse_date_label({}, { locale })}
          </Text>
        )}
        {AsyncResult.isInitial(catalog) && (
          <MonthCalendarSkeleton
            locale={locale}
            label={m.account_loading({}, { locale })}
          />
        )}
        {dates && (
          <SpaceCalendar
            dates={dates}
            today={today}
            date={date}
            locale={locale}
            onDateChange={select}
          />
        )}
        <BookButton date={date} />
      </View>
    </Card>
  );
}

function PastReservations({
  rows,
  passes,
  savings,
  showAll: showAllRows = false,
  showHeading = true,
}: {
  readonly rows: ReadonlyArray<ReservationListRow>;
  readonly passes: ReadonlyArray<CustomerHeldUnlimitedPass>;
  /** Whether the group ends with the packs and passes offer. */
  readonly savings: boolean;
  /** Show the complete history when it has its own filter. */
  readonly showAll?: boolean;
  readonly showHeading?: boolean;
}) {
  const locale = useAppLocale();
  const selection = useContext(SelectionContext);
  const sharedExpansion = useContext(PastReservationsExpansion);
  const localExpansion = useState(false);
  const [all, setAll] = sharedExpansion ?? localExpansion;
  const shown =
    all || showAllRows
      ? rows
      : rows.filter(
          (row, index) =>
            index < pastPreviewCount ||
            Option.exists(
              reservationStatusTarget(row),
              (id) => id === selection?.orderId
            )
        );
  return (
    <View>
      {showHeading && (
        <SectionHeader title={m.reservations_section_past({}, { locale })} />
      )}
      <View style={passes.length > 0 && styles.stack}>
        {passes.map((pass) => (
          <UnlimitedPeriodItem key={pass.passId} pass={pass} />
        ))}
        {shown.length > 0 && (
          <ReservationRows
            rows={shown}
            place="past"
            footer={
              !showAllRows && rows.length > shown.length ? (
                <Button
                  variant="text"
                  label={m.reservations_show_all_past({}, { locale })}
                  onPress={() => setAll(true)}
                />
              ) : undefined
            }
            stickyFooter={savings ? <PastSavingsFooter /> : undefined}
          />
        )}
      </View>
    </View>
  );
}

function ReservationRows({
  rows,
  place,
  footer,
  stickyFooter,
}: {
  readonly rows: ReadonlyArray<ReservationListRow>;
  readonly place: "later" | "past";
  readonly footer?: ReactNode;
  /** The group's last row, pinned above the tab bar while the group scrolls. */
  readonly stickyFooter?: ReactNode;
}) {
  const [obstruction, setObstruction] = useState(0);
  useToastObstruction(obstruction);
  return (
    <StickyFooterGroup
      style={styles.group}
      footer={stickyFooter}
      pinnedStyle={styles.pinnedFooter}
      onObstruction={setObstruction}
    >
      {rows.map((row, index) => (
        <ReservationRow
          key={row.id}
          row={row}
          place={place}
          divided={index > 0}
        />
      ))}
      {footer}
    </StickyFooterGroup>
  );
}

/** A later or past booking: its day's tile, name and time. */
function ReservationRow({
  row,
  place,
  divided = false,
  featured = false,
}: {
  readonly row: ReservationListRow;
  readonly place: "later" | "past";
  readonly divided?: boolean;
  readonly featured?: boolean;
}) {
  const locale = useAppLocale();
  const open = useOpenReservation();
  const selection = useContext(SelectionContext);
  const { isExpanded, fontScale } = useViewport();
  const view = reservationRowView(row, place, locale);
  const target = reservationStatusTarget(row);
  const packPaid = isPackPaid(row);
  const selected = Option.exists(target, (id) => id === selection?.orderId);
  const hasChevron = Option.isSome(target) && selection === undefined;
  const past = place === "past";
  const dateTone = past ? "dim" : "soft";
  const badge = Option.map(view.badge, (kind) => ticketBadge(kind, locale));
  const stackedBadge = Option.isSome(badge) && isExpanded && fontScale >= 1.3;
  // The badge's height: the chevron centres in the space below it.
  const [badgeHeight, setBadgeHeight] = useState(0);
  const content = (
    <>
      {divided && <View aria-hidden style={styles.divider} />}
      {Option.match(view.date, {
        onSome: (parts) => (
          <DateTile
            parts={parts}
            tone={featured ? "strong" : dateTone}
            compact
          />
        ),
        onNone: () => <DateTilePlaceholder />,
      })}
      <View style={styles.rowText}>
        {/* Give enlarged titles the full width of the fixed list pane. */}
        <View
          style={[styles.rowTitleLine, stackedBadge && styles.stackedBadge]}
        >
          <Text
            variant="bodyStrong"
            style={[
              styles.rowTitle,
              Option.isSome(badge) && !stackedBadge && styles.rowTitleBeside,
              past ? styles.pastTitle : undefined,
            ]}
          >
            {view.title}
          </Text>
          {Option.match(badge, {
            onSome: (badge) => (
              <View
                onLayout={(event) =>
                  setBadgeHeight(event.nativeEvent.layout.height)
                }
                style={hasChevron && styles.rowBadge}
              >
                <Badge
                  label={badge.label}
                  tone={badge.tone}
                  icon={badge.icon}
                  stacked
                />
              </View>
            ),
            onNone: () => null,
          })}
        </View>
        <Text variant="bodySmall" style={styles.rowDetail}>
          {view.detail}
        </Text>
        {packPaid && <EntryPackBadge />}
        {!past && rowOffersWithdrawal(row) && Option.isSome(target) && (
          <WithdrawalLink
            orderId={target.value}
            style={styles.rowWithdrawal}
            underlined
          />
        )}
      </View>
      {hasChevron && (
        <View
          style={[
            styles.rowChevron,
            Option.isSome(badge) && { paddingTop: badgeHeight + space.xs },
          ]}
        >
          <Icon icon={ChevronRight} size={20} color={color.ink3} />
        </View>
      )}
    </>
  );
  return Option.match(target, {
    onNone: () => (
      <View accessible style={styles.row}>
        {content}
      </View>
    ),
    onSome: (orderId) => (
      <Pressable
        role="link"
        aria-current={selected ? "page" : undefined}
        aria-selected={selected && Platform.OS !== "web" ? true : undefined}
        onPress={() => (selection?.onSelect ?? open)(orderId)}
        style={({ pressed }) => [
          styles.row,
          selected && styles.selectedRow,
          pressed && styles.pressed,
        ]}
      >
        {content}
      </Pressable>
    ),
  });
}

/** The next booking as its ticket, with its PIN one tap away. */
function NextReservation({
  row,
  fresh,
  unreachable,
}: {
  readonly row: ReservationListRow;
  readonly fresh: boolean;
  readonly unreachable: boolean;
}) {
  const locale = useAppLocale();
  const open = useOpenReservation();
  const establishment = AsyncResult.value(useAtomValue(establishmentAtom));
  const view = nextReservationView(row, DateTime.nowUnsafe(), locale, {
    fresh,
    unreachable,
  });
  const target = reservationStatusTarget(row);
  const packPaid = isPackPaid(row);
  return (
    <BookingTicket
      onPress={Option.getOrUndefined(
        Option.map(target, (orderId) => () => open(orderId))
      )}
      lead={Option.getOrUndefined(
        Option.map(view.countdown, (countdown) => ({
          kind: "countdown" as const,
          text: countdownText(countdown, locale),
        }))
      )}
      badge={ticketBadge(view.badge, locale)}
      date={Option.getOrUndefined(view.date)}
      title={view.title}
      lines={[
        view.when,
        ...Option.toArray(Option.map(establishment, establishmentPlace)),
      ]}
      stub={packPaid ? "column" : "row"}
    >
      {packPaid && <EntryPackBadge />}
      <NextAccessLine
        access={view.access}
        orderId={Option.getOrUndefined(target)}
        withdrawable={rowOffersWithdrawal(row)}
      />
    </BookingTicket>
  );
}

function AccessTile({ waiting = false }: { readonly waiting?: boolean }) {
  return (
    <View
      aria-hidden
      style={[styles.accessTile, waiting && styles.accessTileWaiting]}
    >
      <Icon
        icon={waiting ? Hourglass : KeyRound}
        size={20}
        color={waiting ? color.navy : color.positiveInk}
      />
    </View>
  );
}

/**
 * The least width the stub's text keeps: what fits beside the action at the
 * default font size, growing with the system font so the action wraps under
 * the text rather than squeezing it.
 */
const useStubTextWidth = () => {
  const { availableWidth, fontScale } = useViewport();
  // Keep the access tile and copy target beside the PIN at narrow widths.
  const availableText = Math.max(84, availableWidth - 172);
  return { minWidth: Math.min(140 * fontScale, availableText) };
};

/** The stub of the next booking's ticket: today's PIN, or the way to it. */
function NextAccessLine({
  access,
  orderId,
  withdrawable,
}: {
  readonly access: NextAccess;
  readonly orderId: CustomerReservationOrderId | undefined;
  readonly withdrawable: boolean;
}) {
  const locale = useAppLocale();
  const open = useOpenReservation();
  const stubTextWidth = useStubTextWidth();
  const withdrawalLink =
    orderId !== undefined && withdrawable ? (
      <WithdrawalLink
        orderId={orderId}
        style={styles.stubWithdrawal}
        underlined
      />
    ) : null;
  switch (access._tag) {
    case "Unavailable":
      return withdrawalLink;
    case "Offline":
      return <PinOfflineNote />;
    case "Pin":
      return orderId === undefined ? null : (
        <>
          {withdrawalLink && (
            <View style={styles.stubActions}>{withdrawalLink}</View>
          )}
          <TodayPin code={access.code} until={access.until} orderId={orderId} />
        </>
      );
    case "Ready":
      return orderId === undefined ? null : (
        <View style={styles.stubActions}>
          {withdrawalLink}
          <AccessPinButton orderId={orderId} />
          {access.hint !== undefined && (
            <Text variant="hint" style={styles.stubHint}>
              {access.hint}
            </Text>
          )}
        </View>
      );
    case "AfterPayment":
      return (
        <>
          <AccessTile waiting />
          <Text variant="subhead" style={[styles.stubText, stubTextWidth]}>
            {m.reservations_pin_after_payment({}, { locale })}
          </Text>
          {orderId !== undefined && (
            <Button
              variant="secondary"
              size="small"
              width="content"
              label={m.reservations_check({}, { locale })}
              onPress={() => open(orderId)}
            />
          )}
        </>
      );
  }
}

/** Today's PIN on the ticket, with Copy. */
function TodayPin({
  code,
  until,
  orderId,
}: {
  readonly code: string;
  readonly until: string;
  readonly orderId: CustomerReservationOrderId;
}) {
  const locale = useAppLocale();
  const toast = useToast();
  const stubTextWidth = useStubTextWidth();
  const [copied, copy] = useAtom(copyAccessCodeAtom(orderId));
  useAccessPinView(useIsFocused());
  // Says how the copy went, once per copy.
  useEffect(() => {
    if (copied.waiting || AsyncResult.isInitial(copied)) return;
    toast.show(
      AsyncResult.isSuccess(copied)
        ? { message: m.reservations_access_copied({}, { locale }) }
        : {
            message: m.reservations_access_copy_failed({}, { locale }),
            tone: "neutral",
          }
    );
  }, [copied, toast, locale]);
  return (
    <>
      <AccessTile />
      <View style={[styles.stubText, stubTextWidth]}>
        <Text variant="hint">
          {m.reservations_pin_today_until({ time: until }, { locale })}
        </Text>
        <Text
          numeric
          aria-label={m.reservations_access_code_label(
            { digits: code.split("").join(" ") },
            { locale }
          )}
          style={styles.pin}
        >
          {accessPinGroups(code).join(" ")}
        </Text>
      </View>
      <Pressable
        role="button"
        aria-label={m.reservations_access_copy({}, { locale })}
        disabled={copied.waiting}
        hitSlop={space.xs}
        onPress={() => copy(code)}
        style={({ pressed }) => [styles.copy, pressed && styles.pressed]}
      >
        <Icon icon={Copy} size={20} />
      </Pressable>
    </>
  );
}

/** The chevron and the gap before it, which a row's badge spans. */
const rowChevronColumn = 20 + space.md;

const styles = StyleSheet.create({
  packBadge: { alignItems: "flex-start" },
  filters: {
    alignItems: "stretch",
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.group,
    borderWidth: 1,
    flexDirection: "row",
    gap: space.xs,
    padding: space.xs,
  },
  filterTab: {
    alignItems: "center",
    borderRadius: radius.tile,
    flex: 1,
    gap: space.xxs,
    justifyContent: "center",
    minHeight: 58,
    minWidth: 0,
    paddingHorizontal: space.xs,
    paddingVertical: space.xs,
  },
  filterTabActive: { backgroundColor: color.actionTint },
  filterLabel: { textAlign: "center" },
  filterLabelActive: { color: color.action },
  invited: { marginTop: space.xl },
  invitedBadge: { marginTop: space.xs },
  paneMasthead: { backgroundColor: color.navy, paddingBottom: space.md },
  stack: { gap: space.lg },
  rowDetail: { marginTop: 2 },
  selectedRow: { backgroundColor: color.actionTint },
  // A row's chevron, centred in the row or in the space below its badge.
  rowChevron: { alignSelf: "stretch", justifyContent: "center" },
  // Line 1: the title, then the status badge reaching over the chevron, or
  // under the title when large text leaves it less than half the line.
  rowTitleLine: {
    alignItems: "flex-start",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
    justifyContent: "space-between",
  },
  stackedBadge: {
    flexDirection: "column",
    flexWrap: "nowrap",
    gap: space.xxs,
  },
  rowTitle: { flexShrink: 1 },
  rowTitleBeside: { flexBasis: "50%", flexGrow: 1 },
  rowBadge: { marginRight: -rowChevronColumn },
  rowWithdrawal: { alignSelf: "flex-start", marginTop: 2 },
  stubActions: { gap: space.sm, width: "100%" },
  stubHint: { textAlign: "center" },
  stubWithdrawal: { alignSelf: "center" },
  pressed: { opacity: 0.7 },
  group: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.group,
    borderWidth: 1,
    overflow: "hidden",
  },
  // The pinned savings footer, between the Past group's sides.
  pinnedFooter: {
    borderColor: color.line,
    borderLeftWidth: 1,
    borderRightWidth: 1,
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space.md,
    minHeight: 72,
    paddingHorizontal: 14,
    paddingVertical: space.md,
  },
  divider: {
    backgroundColor: color.divider,
    height: 1,
    left: 82,
    position: "absolute",
    right: 0,
    top: 0,
  },
  rowText: { flex: 1, minWidth: 0 },
  // The stub's text keeps room to read; at large font sizes the action
  // wraps under it (see `useStubTextWidth`).
  stubText: { flexBasis: 0, flexGrow: 1 },
  skeletonText: { gap: space.sm },
  sectionSkeleton: { paddingBottom: space.sm, paddingTop: space.xl },
  gateSkeleton: {
    alignItems: "flex-start",
    gap: space.md,
    paddingHorizontal: space.xl,
    paddingVertical: space.xxl,
  },
  pastTitle: { color: color.ink2 },
  compactPrompt: { gap: space.md },
  nothingTitle: { textAlign: "center" },
  accessTile: {
    alignItems: "center",
    backgroundColor: color.positiveTint,
    borderRadius: radius.tile,
    height: 40,
    justifyContent: "center",
    width: 40,
  },
  accessTileWaiting: { backgroundColor: color.sunken },
  pin: { ...brandText(24, 30, 700, 2), color: color.navy },
  copy: {
    alignItems: "center",
    backgroundColor: color.sunken,
    borderRadius: 20,
    height: 40,
    justifyContent: "center",
    width: 40,
  },
});
