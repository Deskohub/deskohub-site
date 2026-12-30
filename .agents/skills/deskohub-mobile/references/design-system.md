# App design system

The approved boards (foundation 00–00e, screens 01–38) are built from shared
pieces: base components and tokens in `src/ui/`, booking pieces in
`src/booking/ui/`, and the booking ticket in
`src/account/reservations/booking-ticket.tsx`. A development build shows them
at `/dev/design-system` and `/dev/booking-components` (`__DEV__` only, never
in a release build). Build a screen from these; add to them only when a board
shows something none of them draws.

## Tokens (`src/ui/tokens.ts`)

- `color` names roles, not hues: `paper` (the canvas), `surface`, `sunken`,
  `navy`, `ink2`, `ink3`, `line`, `divider`, `action` (burned orange) and its
  pressed and tint shades, `danger`, `positive`, `warning`, the calendar and
  arrow greys, and so on. Screens never write a hex colour: a board colour
  without a role becomes a token with a comment saying where it shows.
- `space` (with `gutter`), `radius`, `shadow`, `touchTarget` (48),
  and `typeScale` with `brandText` for the brand font.
- Icons are lucide glyphs drawn through `Icon` (`src/ui/icon.tsx`) at an
  `IconSize`; the icon is hidden from assistive tech and its control carries
  the name. Prefer a familiar icon for compact actions and keep the full
  touch target. Label destinations and ambiguous actions visibly.

## Shared components

- Screens: `ScrollScreen`, `Screen`, `AppBar`, the navy `Masthead`,
  `ActionFooter` (the screen's main action, above the keyboard), `TabBar`.
- Content: `ListGroup`, `ListRow`, `SectionHeader`, `Card`, `Notice`,
  `Badge`, `EmptyState`, `GateCard`, `Skeleton`, `SkeletonGroup`,
  `ErrorState`, `RefreshingIndicator` for a screen's async states.
- Controls: `Button` (a Lucide `icon`, or a provider's full-colour `mark`
  from `provider-marks.ts`, such as Google's "G") and `ButtonRow`, `IconButton` (its `label` is required:
  every icon-only control has a screen-reader name), `TextField` and the field
  pieces in `field.tsx`, `SelectField`, `SearchField` (a list's filter; its
  placeholder is its name), `CountryField` (the searchable country sheet),
  `Checkbox`, `Switch` (optionally with a `label` before the track, grey off
  and orange on, and an `icon` its thumb always holds, as the Date heading's
  Overnight switch),
  `ToggleRow`, the radio card pieces in `radio-card.tsx`, `SegmentedChoice`, `ChoiceList`.
- Overlays: `Dialog`, `ConfirmDialog`, `BottomSheet` (an optional fixed
  `header`, such as a `SearchField`; it stays above the keyboard), and the
  toast. A pick list in a sheet marks the chosen `ListRow` with `selected`.
- The update offer (`src/updates/`), in two presentations of one prompt:
  `UpdateBanner`, the prominent navy banner over the bottom of the screen,
  and `QuietUpdateOffer`, the quiet light card (`UpdateOfferCard`) a
  critical flow draws as the first item of its scrolling content.
- Booking: `BookingBar` (the expandable price bar with its itemized
  breakdown), the step progress, `BookingSectionHeading` (an aside, a text
  action, or a `control` on the right, such as the Overnight switch),
  `MonthCalendar`, `OvernightStayTimes` (the clock line under the calendar), the hold timer chip,
  `PriceLines`, and one money formatter (`src/i18n/money-format.ts`).
- The booking ticket: one `BookingTicket` for Today, My bookings and the
  booking view, with `DateTile`, the status badge always at the top right,
  `BookingSteps` under the perforation, and `BookingTicketSkeleton` while it
  loads.

## Behaviour rules

- Toasts: `useToast().show(...)` under the root `ToastProvider`. Anything
  fixed to the bottom (labeled tab bar, action footer, booking
  bar) reports what it covers with `useToastObstruction`, and toasts rise
  above it. Never offset a toast by hand. Another floating overlay at the
  bottom (the update banner) sits at `useFloatingBottomOffset()`.
- Update offer: `UpdateOfferProvider` at the root checks once and shares the
  one prompt, so accepting or dismissing it in either presentation does it
  in both. Critical flows (sign-in, sign-up onboarding, the booking steps
  and checkout, Profile opened from checkout) draw `QuietUpdateOffer` first
  in their scrolling content, with `backdrop="navy"` on the sign-in
  masthead and `"paper"` on the canvas; it scrolls with the screen, never
  pinned. Everywhere else (tab roots, account pages, reservations) the
  banner shows. A screen that shows the card, or a transient screen that
  should show no offer (auth callback, with `useUpdateOfferHost`), hosts
  the offer while focused and the banner stays away; the booking and
  onboarding stack layouts host it for their whole flow, loading and error
  states included. Never list routes.
- Launch motion lives in `src/ui/launch-motion.tsx`. Match the native
  splash at rest, finish the active quick flip before a restart or failure,
  and keep the error die still with only its center face in danger red.
  Every reveal, including one after an update attempt, crossfades the resting
  die into the mounted routes on the native driver, with a slight swell.
  Reduced motion keeps the fade and drops the swell. The routes take no
  touches until `onRevealed`, so keep the reveal and its fallback timer
  within 250 ms. Web skips the native launch overlay.
  The web launch screen in `public/index.html` pulses the resting die.
- To profile the reveal, open `deskohub://dev/reveal-benchmark` in the
  Android development client using the device panel. Let startup settle.
  From `apps/deskohub-mobile`, reset the app counters with
  `adb -s <serial> shell dumpsys gfxinfo cz.deskohub.workspace reset`.
  Press “Run five reveals” and wait for the button to return. Then run
  `adb -s <serial> shell dumpsys gfxinfo cz.deskohub.workspace framestats | bun scripts/reveal-frames.ts`.
  Compare the same device, resolution, refresh rate and build mode without
  recording. Repeat for warm results. The screen measures first React commit
  to completion and React render cost. Commits are not displayed frames.
  Android reports whole-run jank (including controls), plus a bounded ring
  of recent frames for draw recording (DrawStart to SyncQueued) and latency
  (IntendedVsync to FrameCompleted). Check playback visually in a separate
  run. A skipped or failed animation can look cheap. This isolates the reveal
  from route startup and does not measure a cold launch or physical GPU.
- On sparse tabs, give the space to useful booking choices. Keep venue photos
  and product illustrations small enough to leave the actions in view.
- Use skeletons for initial reads. Match the size and position of the final
  artwork, text, controls and columns at each breakpoint. Supply a layout
  for every read, including nested reads after changes to dates, filters,
  capacity or product. Delay each response separately and compare the
  positions of surrounding content with the loaded state. Keep usable
  content visible during refresh. Reserve the shared `LoadingIndicator`
  (the logo die) for indeterminate actions such as saving and downloads.
- Keyboard: `useKeyboardShown` and `keyboard-viewport.ts`; the focused field
  and the footer's action stay above the keyboard. A scroll view with text
  fields above a footer or bar takes `useFocusedFieldScroll` and provides its
  `FocusedFieldContext` (`ScrollScreen` already does): on focus, and when the
  keyboard shrinks the view, the focused `TextField` (label to messages)
  scrolls to end 16 dp above what follows. A new error alone moves nothing.
- Text: `Text` with a `typeScale` variant and a tone. Labels wrap or shrink;
  never truncate a label. Every screen holds at 360 dp, with text 30% longer
  and at 200% font size. A layout that changes at a text size reads
  `useFontScale` or `useViewport`, never `useWindowDimensions`: Android
  reports 130% as 1.29999995.
- Radio groups spread `useChoiceGroup`'s props on their options. In a browser
  the group is one tab stop with arrow keys and Space. Pass
  `arrowKeys: "focus"` where a choice saves at once, as on Language. Never set
  `tabIndex={-1}` on a pressable on Android: React Native also removes its
  click action, so a hardware keyboard's Enter can't choose it.
- Live regions: `Text` needs `accessibilityLiveRegion` beside `aria-live`, and
  a `View` that is empty or draws nothing needs `collapsable={false}`, or
  Android has no region to announce.
- Names and formats: product names are the catalog's (the website's) names,
  with short seat labels for the entry pack picker and its summary. Use
  the same label in both places, including `Pracovní stanice` in Czech.
  Times follow the device's 12- or 24-hour setting. Booking dates are Prague dates.

## What not to build

- Headlines, subtitles or helper text a board doesn't show, or text that
  restates what the screen already shows.
- A second loading indicator, toast, ticket, price bar, money formatter or
  calendar; a screen-local colour, size or font.
- Site React components inside the app.
- Tests that assert copy wording; check structure and behaviour.
