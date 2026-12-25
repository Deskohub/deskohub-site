import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { formatCurrencyAmount } from "@deskohub/i18n/currency";
import {
  type AgentToolErrorResult,
  withEarlierBookingRelease,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { withMeetingRoomEarlySetup } from "@deskohub/workspace-domain/features/reservation/meeting-room-early-setup-link";
import { Cause, Match, Option } from "effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { ChoiceCard } from "@/shared/components/ui/choice-card";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
} from "@/shared/components/ui/form";
import { SegmentedControl } from "@/shared/components/ui/segmented-control";
import {
  ThemedFormMessage,
  ThemedInput,
} from "@/shared/components/ui/themed-view-controls";
import type { AgentToolMoney } from "../agent-tool-money";
import type { CheckAvailabilityResult } from "../check-availability.schema";
import type { GetQuoteResult } from "../get-quote.schema";
import type { AgentOffering } from "../list-offerings.schema";
import type { StartReservationResult } from "../start-reservation.schema";
import {
  type BookingDraftSchema,
  type BookingSelection,
  type BookingStart,
  type BookingTableSlotSelection,
  getBookingFamilies,
  getFamilyOfferings,
  getInitialDraft,
  getTeamTablePeopleRange,
  makeBookingDraftSchema,
} from "./booking-draft";
import type { BookingRequestFailed, BookingToolFailed } from "./booking-host";

/** An availability check, with the quote when the selection looked free. */
type BookingCheck = {
  readonly availability: CheckAvailabilityResult;
  readonly quote?: GetQuoteResult;
  /** The selection as quoted, which a booking reuses. */
  readonly selection?: BookingSelection;
};

type BookingFailure = BookingToolFailed | BookingRequestFailed;

type BookingFormProps = {
  readonly start: BookingStart;
  readonly check: AsyncResult.AsyncResult<BookingCheck, BookingFailure>;
  readonly tableSlots: AsyncResult.AsyncResult<
    CheckAvailabilityResult,
    BookingFailure
  >;
  readonly reservation: AsyncResult.AsyncResult<
    StartReservationResult,
    BookingFailure
  >;
  /** Whether the host failed to open the last link. */
  readonly linkFailed: boolean;
  /** Called on each change to the selection, which makes results stale. */
  readonly onSelectionChange: () => void;
  /** Called with the tool arguments when the selection is valid. */
  readonly onCheck: (selection: BookingSelection) => void;
  readonly onFindTableTimes: (selection: BookingTableSlotSelection) => void;
  readonly onTableDateOrPeopleChange: () => void;
  /** Called with the quoted selection and the customer's early-setup choice. */
  readonly onReserve: (
    selection: BookingSelection,
    earlySetup: boolean
  ) => void;
  readonly onOpenLink: (url: string) => void;
};

const formatMoney = ({ amount, currency }: AgentToolMoney, locale: Locale) =>
  formatCurrencyAmount({ amount, currency, locale });

// The view runs in the customer's browser, so the time is in their zone.
const formatExpiry = (instant: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(Date.parse(instant));

// A bookable date, `YYYY-MM-DD`, in the customer's language.
const formatDate = (date: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(Date.parse(date));

/**
 * The view's own wording for a tool error. The customer can act on a few
 * codes; the rest can only be retried or booked on the site.
 */
const getToolErrorMessage = (
  error: AgentToolErrorResult["error"],
  locale: Locale
) =>
  withEarlierBookingRelease(error, getToolErrorReason(error, locale), locale);

const getToolErrorReason = (
  error: AgentToolErrorResult["error"],
  locale: Locale
) =>
  Match.value(error).pipe(
    Match.discriminators("code")({
      date_out_of_range: ({ earliest, latest }) =>
        m.bookingWidgetErrorDateOutOfRange(
          {
            earliest: formatDate(earliest, locale),
            latest: formatDate(latest, locale),
          },
          { locale }
        ),
      rate_limited: () => m.bookingWidgetErrorRateLimited({}, { locale }),
      selection_unavailable: () =>
        m.bookingWidgetErrorSelectionUnavailable({}, { locale }),
      entry_pack_unavailable: () =>
        m.coworkEntryPackUnavailableDescription({}, { locale }),
      profile_incomplete: () =>
        m.bookingWidgetErrorProfileIncomplete({}, { locale }),
      account_unavailable: () =>
        m.bookingWidgetErrorAccountUnavailable({}, { locale }),
      reservation_conflict: () =>
        m.bookingWidgetErrorReservationConflict({}, { locale }),
      payment_in_progress: () =>
        m.bookingWidgetErrorPaymentInProgress({}, { locale }),
    }),
    Match.orElse(() => m.bookingWidgetErrorUnavailable({}, { locale }))
  );

const getFailureMessage = (
  cause: Cause.Cause<BookingFailure>,
  locale: Locale
) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => m.bookingWidgetRequestFailed({}, { locale }),
    onSome: (failure) =>
      failure._tag === "BookingToolFailed"
        ? getToolErrorMessage(failure.error, locale)
        : m.bookingWidgetRequestFailed({}, { locale }),
  });

/**
 * The booking view: the customer picks a family, its options and a date,
 * checks availability and the price, and continues on the site, either
 * through the Pay page of a booking started here or the prefilled
 * reservation page. Results are announced through live regions that stay
 * mounted.
 */
export function BookingForm({
  start,
  check,
  reservation,
  linkFailed,
  onSelectionChange,
  onCheck,
  onFindTableTimes,
  onTableDateOrPeopleChange,
  onReserve,
  onOpenLink,
  tableSlots,
}: BookingFormProps) {
  const { locale } = start;
  const draft = useBookingDraftForm(start, onSelectionChange);
  const checked = AsyncResult.isSuccess(check) ? check.value : undefined;
  const reserved = AsyncResult.isSuccess(reservation)
    ? reservation.value
    : undefined;
  const earlySetup = useEarlySetupChoice(check, checked);

  return (
    <main className="space-y-5 p-4 text-navy-blue">
      <h1 className="text-xl">{m.bookingWidgetTitle({}, { locale })}</h1>
      <BookingSelectionFields
        check={check}
        draft={draft}
        onCheck={onCheck}
        onFindTableTimes={onFindTableTimes}
        onSelectionChange={onSelectionChange}
        onTableDateOrPeopleChange={onTableDateOrPeopleChange}
        start={start}
        tableSlots={tableSlots}
      />
      <BookingCheckStatus
        check={check}
        checked={checked}
        locale={locale}
        offerings={start.offerings}
        reservation={reservation}
        reserved={reserved}
      />
      <BookingAlerts
        check={check}
        tableSlots={draft.family === "table" ? tableSlots : undefined}
        linkFailed={linkFailed}
        locale={locale}
        reservation={reservation}
      />
      {checked?.quote && checked.selection && (
        <BookingNextStep
          check={check}
          earlySetup={earlySetup}
          onOpenLink={onOpenLink}
          onReserve={onReserve}
          quote={checked.quote}
          reservation={reservation}
          reserved={reserved}
          selection={checked.selection}
          start={start}
        />
      )}
    </main>
  );
}

type BookingCheckResult = BookingFormProps["check"];

type BookingReservationResult = BookingFormProps["reservation"];

/** The selection form and the fields it currently shows. */
const useBookingDraftForm = (
  start: BookingStart,
  onSelectionChange: () => void
) => {
  const form = useForm<
    BookingDraftSchema["Encoded"],
    unknown,
    BookingDraftSchema["Type"]
  >({
    defaultValues: getInitialDraft(start),
    resolver: effectSchemaResolver(makeBookingDraftSchema(start)),
  });
  const [family, duration] = useWatch({
    control: form.control,
    name: ["family", "duration"],
  });
  // Another family or duration asks for other fields, so earlier field
  // errors no longer apply.
  const changeOption = () => {
    form.clearErrors();
    onSelectionChange();
  };
  return { changeOption, duration, family, form };
};

type BookingDraftForm = ReturnType<typeof useBookingDraftForm>;

/** The customer's early-setup choice, kept only while the checked room allows it. */
const useEarlySetupChoice = (
  check: BookingCheckResult,
  checked: BookingCheck | undefined
) => {
  const [chosen, setChosen] = useState(false);
  const available =
    checked?.availability.meeting_room?.early_setup_available === true;
  // As on the site, a completed check whose setup time is taken drops the
  // choice; running, failed or cleared checks keep it.
  if (
    chosen &&
    checked !== undefined &&
    !AsyncResult.isWaiting(check) &&
    !available
  ) {
    setChosen(false);
  }
  return { available, chosen: available && chosen, setChosen };
};

type EarlySetupState = ReturnType<typeof useEarlySetupChoice>;

function BookingSelectionFields({
  check,
  draft,
  onCheck,
  onFindTableTimes,
  onSelectionChange,
  onTableDateOrPeopleChange,
  start,
  tableSlots,
}: {
  readonly check: BookingCheckResult;
  readonly draft: BookingDraftForm;
  readonly onCheck: BookingFormProps["onCheck"];
  readonly onFindTableTimes: BookingFormProps["onFindTableTimes"];
  readonly onSelectionChange: () => void;
  readonly onTableDateOrPeopleChange: () => void;
  readonly start: BookingStart;
  readonly tableSlots: BookingFormProps["tableSlots"];
}) {
  const { locale } = start;
  const { form, family } = draft;
  const [date, tablePeople] = useWatch({
    control: form.control,
    name: ["date", "tablePeople"],
  });
  const slotResponse =
    AsyncResult.isSuccess(tableSlots) && !AsyncResult.isWaiting(tableSlots)
      ? tableSlots.value.table
      : undefined;
  const slots =
    slotResponse?.date === date && slotResponse.seats === Number(tablePeople)
      ? slotResponse
      : undefined;
  const changeDateOrPeople = () => {
    form.clearErrors(["date", "tablePeople"]);
    form.setValue("tableStartTime", "");
    form.setValue("tableEndTime", "");
    onTableDateOrPeopleChange();
    onSelectionChange();
  };
  const checkSelection = (selection: BookingSelection) => {
    if (selection.family === "table") {
      const start = slots?.availableEndsByStart.find(
        ({ startTime }) => startTime === selection.start_time
      );
      if (!start) {
        form.setError(
          "tableStartTime",
          { message: m.bookingWidgetStartTimeRequired({}, { locale }) },
          { shouldFocus: true }
        );
        return;
      }
      if (!start.endTimes.includes(selection.end_time)) {
        form.setError(
          "tableEndTime",
          { message: m.bookingWidgetEndTimeRequired({}, { locale }) },
          { shouldFocus: true }
        );
        return;
      }
    }
    onCheck(selection);
  };
  return (
    // Not a form element: hosts sandbox the view without `allow-forms`, so
    // the browser blocks a submission before its submit event.
    <Form {...form}>
      <div className="space-y-5">
        <FamilyField
          draft={draft}
          offerings={start.offerings}
          locale={locale}
        />
        {family === "cowork" && (
          <TierField
            draft={draft}
            locale={locale}
            offerings={start.offerings}
            onSelectionChange={onSelectionChange}
          />
        )}
        {family === "meeting-room" && (
          <DurationField
            draft={draft}
            locale={locale}
            offerings={start.offerings}
          />
        )}
        <ScheduleFields
          draft={draft}
          onDateChange={changeDateOrPeople}
          onSelectionChange={onSelectionChange}
          start={start}
        />
        {family === "table" && (
          <TeamTableSchedule
            draft={draft}
            onChangeTime={onSelectionChange}
            onChangePeople={changeDateOrPeople}
            onFindTimes={onFindTableTimes}
            slots={slots}
            slotsPending={AsyncResult.isWaiting(tableSlots)}
            start={start}
          />
        )}
        {(family !== "table" ||
          (slots && slots.availableStarts.length > 0)) && (
          <Button
            onClick={form.handleSubmit(checkSelection, onSelectionChange)}
            pending={AsyncResult.isWaiting(check)}
            type="button"
          >
            {m.bookingWidgetCheck({}, { locale })}
          </Button>
        )}
      </div>
    </Form>
  );
}

type DraftFieldProps = {
  readonly draft: BookingDraftForm;
  readonly locale: Locale;
  readonly offerings: ReadonlyArray<AgentOffering>;
};

function FamilyField({ draft, locale, offerings }: DraftFieldProps) {
  return (
    <div className="space-y-2">
      {/* The group's legend names it for assistive technology. */}
      <p aria-hidden="true" className="text-sm font-medium">
        {m.bookingWidgetFamilyLabel({}, { locale })}
      </p>
      <FormField
        control={draft.form.control}
        name="family"
        render={({ field }) => (
          <SegmentedControl
            label={m.bookingWidgetFamilyLabel({}, { locale })}
            name={field.name}
            onValueChange={(value) => {
              field.onChange(value);
              draft.changeOption();
            }}
            options={getBookingFamilies(offerings).map((value) => ({
              value,
              label:
                value === "table"
                  ? (getFamilyOfferings(offerings, value)[0]?.name ?? value)
                  : {
                      cowork: m.bookingWidgetFamilyCowork,
                      "meeting-room": m.bookingWidgetFamilyMeetingRoom,
                      office: m.bookingWidgetFamilyOffice,
                    }[value]({}, { locale }),
            }))}
            value={field.value}
          />
        )}
      />
    </div>
  );
}

function TierField({
  draft,
  locale,
  offerings,
  onSelectionChange,
}: DraftFieldProps & { readonly onSelectionChange: () => void }) {
  return (
    <FormField
      control={draft.form.control}
      name="tier"
      render={({ field }) => (
        <OfferingChoices
          label={m.bookingWidgetTierLabel({}, { locale })}
          locale={locale}
          name={field.name}
          offerings={getFamilyOfferings(offerings, draft.family)}
          onSelect={({ tier }) => {
            if (!tier) return;
            field.onChange(tier);
            onSelectionChange();
          }}
          selected={(offering) => offering.tier === field.value}
        />
      )}
    />
  );
}

function DurationField({ draft, locale, offerings }: DraftFieldProps) {
  return (
    <FormField
      control={draft.form.control}
      name="duration"
      render={({ field }) => (
        <OfferingChoices
          label={m.reservationMeetingRoomDurationLabel({}, { locale })}
          locale={locale}
          name={field.name}
          offerings={getFamilyOfferings(offerings, draft.family)}
          onSelect={(offering) => {
            if (!offering.duration) return;
            field.onChange(offering.duration);
            draft.changeOption();
          }}
          selected={(offering) => offering.duration === field.value}
        />
      )}
    />
  );
}

/** The date and the family's time, length or seat fields. */
function ScheduleFields({
  draft: { duration, family, form },
  onDateChange,
  onSelectionChange,
  start,
}: {
  readonly draft: BookingDraftForm;
  readonly onDateChange: () => void;
  readonly onSelectionChange: () => void;
  readonly start: BookingStart;
}) {
  const { locale } = start;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormField
        control={form.control}
        name="date"
        render={({ field, fieldState }) => (
          <FormItem>
            <FormLabel>
              {family === "office"
                ? m.bookingWidgetFirstDayLabel({}, { locale })
                : m.bookingWidgetDateLabel({}, { locale })}
            </FormLabel>
            <FormControl>
              <ThemedInput
                {...field}
                min={start.today}
                onChange={(event) => {
                  field.onChange(event);
                  onDateChange();
                }}
                type="date"
                variant={fieldState.invalid ? "error" : "default"}
              />
            </FormControl>
            <FieldMessage />
          </FormItem>
        )}
      />
      {family === "meeting-room" && duration !== "day:1" && (
        <FormField
          control={form.control}
          name="startTime"
          render={({ field, fieldState }) => (
            <FormItem>
              <FormLabel>
                {m.bookingWidgetStartTimeLabel({}, { locale })}
              </FormLabel>
              <FormControl>
                <ThemedInput
                  {...field}
                  onChange={(event) => {
                    field.onChange(event);
                    onSelectionChange();
                  }}
                  step={3600}
                  type="time"
                  variant={fieldState.invalid ? "error" : "default"}
                />
              </FormControl>
              <FieldMessage />
            </FormItem>
          )}
        />
      )}
      {family === "office" &&
        (
          [
            ["dayCount", m.reservationOfficeDayCountLabel],
            ["seats", m.reservationOfficeSeatCountLabel],
          ] as const
        ).map(([name, label]) => (
          <FormField
            control={form.control}
            key={name}
            name={name}
            render={({ field, fieldState }) => (
              <FormItem>
                <FormLabel>{label({}, { locale })}</FormLabel>
                <FormControl>
                  <ThemedInput
                    {...field}
                    inputMode="numeric"
                    min={1}
                    onChange={(event) => {
                      field.onChange(event);
                      onSelectionChange();
                    }}
                    type="number"
                    variant={fieldState.invalid ? "error" : "default"}
                  />
                </FormControl>
                <FieldMessage />
              </FormItem>
            )}
          />
        ))}
    </div>
  );
}

function TeamTableSchedule({
  draft: { form },
  start: { locale, offerings },
  onChangePeople,
  onChangeTime,
  onFindTimes,
  slots,
  slotsPending,
}: {
  readonly draft: BookingDraftForm;
  readonly start: BookingStart;
  readonly onChangePeople: () => void;
  readonly onChangeTime: () => void;
  readonly onFindTimes: BookingFormProps["onFindTableTimes"];
  readonly slots: CheckAvailabilityResult["table"];
  readonly slotsPending: boolean;
}) {
  const people = getTeamTablePeopleRange(offerings);
  const priceId = useId();
  const personPrice = getFamilyOfferings(offerings, "table")[0]?.seat_price;
  const starts = slots?.availableStarts ?? [];
  const startTime = useWatch({ control: form.control, name: "tableStartTime" });
  const ends =
    slots?.availableEndsByStart.find((entry) => entry.startTime === startTime)
      ?.endTimes ?? [];
  const findTimes = async () => {
    if (!(await form.trigger(["date", "tablePeople"], { shouldFocus: true })))
      return;
    onChangeTime();
    onFindTimes({
      family: "table",
      date: form.getValues("date"),
      seats: Number(form.getValues("tablePeople")),
    });
  };

  return (
    <div className="space-y-4">
      <FormField
        control={form.control}
        name="tablePeople"
        render={({ field, fieldState }) => (
          <FormItem>
            <FormLabel>
              {m.bookingWidgetTeamTablePeopleLabel({}, { locale })}
            </FormLabel>
            <FormControl aria-describedby={personPrice && priceId}>
              <ThemedInput
                {...field}
                inputMode="numeric"
                max={people.max}
                min={people.min}
                onChange={(event) => {
                  field.onChange(event);
                  onChangePeople();
                }}
                type="number"
                variant={fieldState.invalid ? "error" : "default"}
              />
            </FormControl>
            {personPrice && (
              <p className="text-sm text-muted" id={priceId}>
                {m.bookingWidgetTeamTablePersonPrice(
                  { price: formatMoney(personPrice, locale) },
                  { locale }
                )}
              </p>
            )}
            <FieldMessage />
          </FormItem>
        )}
      />
      <Button
        onClick={() => void findTimes()}
        pending={slotsPending}
        type="button"
        variant="secondary"
      >
        {m.bookingWidgetFindTimes({}, { locale })}
      </Button>
      <div className="text-sm" role="status">
        {slotsPending && m.bookingWidgetChecking({}, { locale })}
        {slots &&
          !slotsPending &&
          starts.length === 0 &&
          m.bookingWidgetNotAvailable({}, { locale })}
      </div>
      {starts.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          <TableTimeField
            draft={form}
            label={m.bookingWidgetStartTimeLabel({}, { locale })}
            name="tableStartTime"
            onChange={() => {
              form.setValue("tableEndTime", "");
              onChangeTime();
            }}
            placeholder={m.bookingWidgetStartTimeRequired({}, { locale })}
            times={starts}
          />
          <TableTimeField
            draft={form}
            label={m.bookingWidgetEndTimeLabel({}, { locale })}
            name="tableEndTime"
            onChange={onChangeTime}
            placeholder={m.bookingWidgetEndTimeRequired({}, { locale })}
            timeLabel={(time) =>
              time <= startTime
                ? m.bookingWidgetNextDayTime({ time }, { locale })
                : time
            }
            times={ends}
          />
        </div>
      )}
    </div>
  );
}

function TableTimeField({
  draft,
  label,
  name,
  onChange,
  placeholder,
  timeLabel,
  times,
}: {
  readonly draft: BookingDraftForm["form"];
  readonly label: string;
  readonly name: "tableStartTime" | "tableEndTime";
  readonly onChange: () => void;
  readonly placeholder: string;
  readonly timeLabel?: (time: string) => string;
  readonly times: readonly string[];
}) {
  return (
    <FormField
      control={draft.control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>
            <select
              {...field}
              className="h-10 w-full rounded-md border border-input bg-surface px-3"
              disabled={times.length === 0}
              onChange={(event) => {
                field.onChange(event);
                onChange();
              }}
              value={times.includes(field.value) ? field.value : ""}
            >
              <option value="">{placeholder}</option>
              {times.map((time) => (
                <option key={time} value={time}>
                  {timeLabel?.(time) ?? time}
                </option>
              ))}
            </select>
          </FormControl>
          <FieldMessage />
        </FormItem>
      )}
    />
  );
}

/** Announces the running and finished check and booking. */
function BookingCheckStatus({
  check,
  checked,
  locale,
  offerings,
  reservation,
  reserved,
}: {
  readonly check: BookingCheckResult;
  readonly checked: BookingCheck | undefined;
  readonly locale: Locale;
  readonly offerings: ReadonlyArray<AgentOffering>;
  readonly reservation: BookingReservationResult;
  readonly reserved: StartReservationResult | undefined;
}) {
  return (
    <div aria-live="polite" className="space-y-2 text-sm" role="status">
      {AsyncResult.isWaiting(check) && (
        <p>{m.bookingWidgetChecking({}, { locale })}</p>
      )}
      {checked && !AsyncResult.isWaiting(check) && (
        <CheckSummary check={checked} locale={locale} offerings={offerings} />
      )}
      {AsyncResult.isWaiting(reservation) && (
        <p>{m.bookingWidgetReserving({}, { locale })}</p>
      )}
      {reserved && !AsyncResult.isWaiting(reservation) && (
        <HeldReservation locale={locale} reserved={reserved} />
      )}
    </div>
  );
}

function HeldReservation({
  locale,
  reserved,
}: {
  readonly locale: Locale;
  readonly reserved: StartReservationResult;
}) {
  return (
    <>
      <p className="font-semibold">
        {m.bookingWidgetHeld(
          {
            expiresAt: formatExpiry(reserved.pay_url_expires_at, locale),
          },
          { locale }
        )}
      </p>
      {reserved.price_changed && (
        <p>
          {m.bookingWidgetPriceChanged(
            { price: formatMoney(reserved.total, locale) },
            { locale }
          )}
        </p>
      )}
    </>
  );
}

function BookingAlerts({
  check,
  linkFailed,
  locale,
  reservation,
  tableSlots,
}: {
  readonly check: BookingCheckResult;
  readonly linkFailed: boolean;
  readonly locale: Locale;
  readonly reservation: BookingReservationResult;
  readonly tableSlots: BookingFormProps["tableSlots"] | undefined;
}) {
  return (
    <div className="space-y-2 text-sm text-burned-orange-ink" role="alert">
      {AsyncResult.isFailure(check) && (
        <p>{getFailureMessage(check.cause, locale)}</p>
      )}
      {tableSlots && AsyncResult.isFailure(tableSlots) && (
        <p>{getFailureMessage(tableSlots.cause, locale)}</p>
      )}
      {AsyncResult.isFailure(reservation) && (
        <>
          <p>{getFailureMessage(reservation.cause, locale)}</p>
          <p>{m.bookingWidgetReserveFallback({}, { locale })}</p>
        </>
      )}
      {linkFailed && <p>{m.bookingWidgetLinkFailed({}, { locale })}</p>}
    </div>
  );
}

type BookingNextStepProps = {
  readonly check: BookingCheckResult;
  readonly earlySetup: EarlySetupState;
  readonly onOpenLink: BookingFormProps["onOpenLink"];
  readonly onReserve: BookingFormProps["onReserve"];
  readonly quote: GetQuoteResult;
  readonly reservation: BookingReservationResult;
  readonly reserved: StartReservationResult | undefined;
  readonly selection: BookingSelection;
  readonly start: BookingStart;
};

/** What the customer can do with a quoted selection: book it here or on the site. */
function BookingNextStep(props: BookingNextStepProps) {
  return (
    <div className="space-y-4">
      <MeetingRoomEarlySetupStep {...props} />
      <ReserveStep {...props} />
      <ReservationPageStep {...props} />
    </div>
  );
}

function MeetingRoomEarlySetupStep({
  check,
  earlySetup,
  reservation,
  reserved,
  selection,
  start,
}: BookingNextStepProps) {
  if (start.mode !== "reserve" || selection.family !== "meeting-room") {
    return null;
  }
  return (
    <EarlySetupChoice
      available={earlySetup.available}
      checked={earlySetup.chosen}
      // A running check replaces this one, and the held booking
      // keeps the choice it was made with.
      disabled={
        AsyncResult.isWaiting(check) ||
        reserved !== undefined ||
        AsyncResult.isWaiting(reservation)
      }
      locale={start.locale}
      onCheckedChange={earlySetup.setChosen}
    />
  );
}

/** The Pay page of the held booking, else the button that starts one. */
function ReserveStep({
  check,
  earlySetup,
  onOpenLink,
  onReserve,
  reservation,
  reserved,
  selection,
  start,
}: BookingNextStepProps) {
  const { locale } = start;
  if (reserved) {
    return (
      <SiteLink
        label={m.bookingWidgetOpenPaymentPage({}, { locale })}
        onOpenLink={onOpenLink}
        opensLinks={start.opensLinks}
        url={reserved.pay_url}
      />
    );
  }
  if (start.mode !== "reserve") {
    return null;
  }
  return (
    <Button
      onClick={() => selection && onReserve(selection, earlySetup.chosen)}
      // A running check replaces the selection and its choices.
      disabled={AsyncResult.isWaiting(check)}
      pending={AsyncResult.isWaiting(reservation)}
      type="button"
    >
      {m.bookingWidgetReserve({}, { locale })}
    </Button>
  );
}

/** The prefilled reservation page, in its own mode or after a failed booking. */
function ReservationPageStep({
  earlySetup,
  onOpenLink,
  quote,
  reservation,
  start,
}: BookingNextStepProps) {
  const { locale } = start;
  if (
    start.mode !== "reservation_page" &&
    !AsyncResult.isFailure(reservation)
  ) {
    return null;
  }
  return (
    <div className="space-y-2">
      {/* After a failed booking, the alert already offers the page. */}
      {start.mode === "reservation_page" && (
        <p className="text-sm">
          {m.bookingWidgetReservationPageHint({}, { locale })}
        </p>
      )}
      <SiteLink
        label={m.bookingWidgetOpenReservationPage({}, { locale })}
        onOpenLink={onOpenLink}
        opensLinks={start.opensLinks}
        url={
          // The quote's link predates the setup choice, so carry it.
          earlySetup.chosen
            ? withMeetingRoomEarlySetup(quote.reservation_url)
            : quote.reservation_url
        }
      />
    </div>
  );
}

function CheckSummary({
  check: { availability, quote, selection },
  locale,
  offerings,
}: {
  readonly check: BookingCheck;
  readonly locale: Locale;
  readonly offerings: ReadonlyArray<AgentOffering>;
}) {
  // The quote includes the workstation the view picked when only
  // workstation desks were left.
  const monitors =
    selection?.family === "cowork" && selection.monitor_option
      ? offerings
          .find(({ tier }) => tier === selection.tier)
          ?.add_ons.find(({ id }) => id === "workstation")
          ?.options?.find(({ id }) => id === selection.monitor_option)?.name
      : undefined;

  return (
    <>
      <p className="font-semibold">
        {availability.available
          ? m.bookingWidgetAvailable({}, { locale })
          : m.bookingWidgetNotAvailable({}, { locale })}
      </p>
      {quote && (
        <>
          <p className="text-base font-semibold">
            {m.bookingWidgetTotal(
              { price: formatMoney(quote.total, locale) },
              { locale }
            )}
          </p>
          {monitors && (
            <p>
              {m.bookingWidgetWorkstationIncluded({ monitors }, { locale })}
            </p>
          )}
          {quote.discount.amount > 0 && (
            <p>
              {m.bookingWidgetDiscount(
                {
                  discount: formatMoney(quote.discount, locale),
                  price: formatMoney(quote.regular_price, locale),
                },
                { locale }
              )}
            </p>
          )}
        </>
      )}
    </>
  );
}

/**
 * The free option to arrive 15 minutes before a meeting room's start, as on
 * the reservation page. It turns on only when the room is free for the setup
 * time too, and otherwise says why.
 */
function EarlySetupChoice({
  available,
  checked,
  disabled,
  locale,
  onCheckedChange,
}: {
  readonly available: boolean;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly locale: Locale;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const reasonId = useId();
  const checkboxId = useId();

  return (
    <div className="space-y-1">
      <ChoiceCard align="center" htmlFor={checkboxId} tone="neutral">
        <Checkbox
          aria-describedby={available ? undefined : reasonId}
          checked={checked}
          disabled={disabled || !available}
          id={checkboxId}
          onCheckedChange={(value) => onCheckedChange(value === true)}
        />
        <span className="text-sm font-medium">
          {m.reservationMeetingRoomEarlySetupLabel({}, { locale })}
        </span>
      </ChoiceCard>
      {!available && (
        <p className="text-sm text-muted" id={reasonId}>
          {m.reservationMeetingRoomEarlySetupUnavailable({}, { locale })}
        </p>
      )}
    </div>
  );
}

function OfferingChoices({
  label,
  locale,
  name,
  offerings,
  onSelect,
  selected,
}: {
  readonly label: string;
  readonly locale: Locale;
  readonly name: string;
  readonly offerings: ReadonlyArray<AgentOffering>;
  readonly onSelect: (offering: AgentOffering) => void;
  readonly selected: (offering: AgentOffering) => boolean;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {offerings.map((offering) => (
          <ChoiceCard
            align="center"
            // Meeting-room durations share a name.
            key={offering.tier ?? offering.duration ?? offering.name}
            // The neutral tone tints the text colour, so it follows the
            // host's theme; the plain tone is white.
            tone="neutral"
          >
            <input
              checked={selected(offering)}
              name={name}
              onChange={() => onSelect(offering)}
              type="radio"
              value={offering.tier ?? offering.duration}
            />
            <span className="flex flex-col gap-0.5">
              <span className="font-semibold">
                {offering.duration_label ?? offering.name}
              </span>
              <span className="text-sm text-muted">
                {{
                  day: m.bookingWidgetPricePerDay,
                  booking: m.bookingWidgetPricePerBooking,
                }[offering.price_unit](
                  { price: formatMoney(offering.advertised_price, locale) },
                  { locale }
                )}
              </span>
            </span>
          </ChoiceCard>
        ))}
      </div>
    </fieldset>
  );
}

/** A field's validation message, in the view's small alert style. */
function FieldMessage() {
  return <ThemedFormMessage />;
}

/**
 * A site page link. A click asks the host to open it in the customer's
 * browser; the address stays visible, so the customer can copy it when
 * the host can't.
 */
function SiteLink({
  label,
  onOpenLink,
  opensLinks,
  url,
}: {
  readonly label: string;
  readonly onOpenLink: (url: string) => void;
  readonly opensLinks: boolean;
  readonly url: string;
}) {
  return (
    <div className="flex flex-col items-start gap-1">
      <Button asChild>
        <a
          href={url}
          onClick={(event) => {
            if (!opensLinks) return;
            event.preventDefault();
            onOpenLink(url);
          }}
          rel="noreferrer"
          target="_blank"
        >
          {label}
        </a>
      </Button>
      <span className="break-all text-xs text-muted">{url}</span>
    </div>
  );
}
