# Workspace inbound contract index

[Feature inventory](workspace-feature-parity.md) · [Customer account](workspace-account-parity.md) · [Booking](workspace-booking-parity.md) · [Passes](workspace-pass-parity.md) · [Staff](workspace-admin-parity.md)

Use this index to find a transport operation, then check its callers in the journey matrices. Contracts show what can cross a boundary. A registered route can lack a screen, multiple commands can call one operation, and one command can call several operations. Internal RPCs are not public API grants.

## Workspace RPC

Grouped by the prefix in [WorkspaceRpcs.requests](../../../../packages/workspace-rpc/src/workspace-rpcs.ts). Combine the prefix and member with a dot. Some web actions call application services locally and therefore have no corresponding RPC.

| Group | Operations |
| --- | --- |
| `Account` | `agentConsent`, `agentSession`, `completeProfile`, `customerLink`, `deleteAccount`, `isSignedIn`, `lookupAresBusiness`, `page`, `reservationCheckout`, `savedLocalePreference`, `storedProfile`, `updateLocalePreference`, `updateProfile` |
| `AccountDataExport` | `availability`, `snapshot` |
| `AdminAccess` | `createStandaloneAccessCode`, `currentAccess`, `grantAdministrator`, `listAdministrators`, `revokeAdministrator` |
| `AdminCampaigns` | `listDiscountGroups`, `listPublishedEmails`, `runOperation` |
| `AdminCli` | `approveAuthentication`, `describeApproval`, `listSessions`, `renameSession`, `revokeSession` |
| `AdminCustomers` | `exportCustomers`, `getCustomer`, `getCustomerActivity`, `getCustomerReservationActivity`, `listCustomerReservations`, `listCustomers`, `searchCustomers` |
| `AdminDiscounts` | `codesPage`, `customerCodeCreation`, `customerSections`, `customerVoucherCreation`, `dashboard`, `getCode`, `getVoucher`, `mutate`, `salesPage`, `vouchersPage` |
| `AdminEmails` | `authorizeImageUpload`, `createReusableEmail`, `getReusableEmail`, `listLibrary`, `previewDraft`, `writeReusableEmail` |
| `AdminInvoices` | `archiveInvoice`, `cancelInvoice`, `createInvoice`, `creditInvoice`, `getInvoice`, `getInvoiceBreadcrumb`, `getInvoiceCorrectiveDocumentPdf`, `getInvoiceCreationDefaults`, `getInvoicePartialCreditPdf`, `getInvoicePdf`, `getInvoicePreviewPdf`, `listInvoices`, `markInvoicePaid`, `previewInvoice`, `previewInvoiceCancellation`, `resendInvoice`, `searchInvoiceCustomers` |
| `AdminPasses` | `changePass`, `getAvailability`, `getPass`, `listCustomerPasses`, `listHeldChanges`, `listHeldWithdrawals`, `listPasses`, `listReservationPassLinks`, `listUnreleased`, `retryWithdrawal` |
| `AdminPayments` | `listFioOrderMovements`, `listFioSettlementQueue`, `listOperations`, `listOrders`, `loadOperation`, `loadOrder`, `recordFioManualRefund` |
| `AdminReservations` | `cancelReservation`, `countReservationsNeedingAttention`, `countReservationsNeedingRefund`, `exportReservations`, `findReservationId`, `getBooking`, `getBookingBreadcrumb`, `getOverview`, `getReservation`, `getReservationActivity`, `getReservationOverview`, `getReservationProduct`, `listBookings`, `listReservations`, `mutateAccess`, `restoreReservation`, `settleWithdrawal` |
| `AnalyticsWarehouse` | `dotyposCustomers` |
| `Avatar` | `commitUpload`, `prepareUpload`, `remove` |
| `Capabilities` | `exchange` |
| `Checkout` | `applyDiscountCode`, `authorizeMockPayment`, `clearDiscountCode`, `continueReservationPayment`, `decideMockPayment`, `openPayState`, `paymentReturnDestination`, `preparePayState`, `preparePaymentRetry`, `processMockPaymentWebhook`, `processNexiWebhook`, `refreshReservationStatus`, `reissuePayState`, `reopenPaymentPage`, `statusPage`, `submitReservation` |
| `Contact` | `submit` |
| `CustomerInvoices` | `correctiveDocument`, `invoice`, `list`, `partialCreditDocument` |
| `EdgeGateway` | `forward`, `forwardStream` |
| `EmailPreferences` | `openPreferences`, `unsubscribeOneClick` |
| `EmailWebhooks` | `receivePostHog`, `receiveResend` |
| `Gallery` | `images` |
| `Legal` | `analyticsPreference`, `clearMarketingManagement`, `confirmMarketingManagement`, `marketingPreferences`, `recordDeviceAnalyticsConsent`, `resolveSilentAnalyticsGrant`, `saveAnalyticsPreference`, `saveMarketingPreferences` |
| `Mobile` | `androidRelease`, `androidReleaseVersions`, `latestAndroidRelease`, `manifest`, `publish` |
| `Passes` | `accountEntryPacks`, `accountUnlimitedPasses`, `cancelUnlimitedAutoRenewal`, `coworkBookingPasses`, `entryPackGiftSignIn`, `resendEntryPackInvitation`, `resolveEntryPackGiftInvitation`, `unlimitedStartDates` |
| `PassesCheckout` | `beginEntryPack`, `beginUnlimited`, `pay`, `readPage`, `refreshPurchaseStatus`, `reprice` |
| `Referrals` | `accountSummary`, `acknowledgeSignupNotice` |
| `ReservationAccess` | `state`, `unlimitedState` |
| `ReservationAvailability` | `activeReservations`, `calendarLimitations`, `faqOccupancy`, `meetingDates`, `meetingStartTimes`, `officeSeatCapacity`, `query`, `tableSlots`, `tables` |
| `ReservationInvitees` | `add`, `resend` |
| `ReservationInvoice` | `manage`, `state` |
| `ReservationPricing` | `advertisedPrices`, `advertisement`, `calendarDefinitions`, `calendarDiscounts`, `calendarSales`, `previewCode` |
| `SavedCards` | `checkoutCards`, `list`, `remove`, `settleEnrollment`, `startEnrollment`, `startReplacement`, `verifyReplacement` |
| `WebMcp` | `prepareQuote` |
| `Withdrawals` | `quote`, `record` |

## Customer HTTP and app

[Customer API including Team Table](../../../../packages/workspace-customer-api/src/workspace-customer-api.ts) and the [Better Auth client subset](../../../../packages/workspace-customer-api/src/customer-auth-api.ts). The latter describes calls to Better Auth, not the complete list of sign-in routes. Team Table depends on the selected API variant. The app column links to a production reference in Expo source. Trace the UI from that reference before marking a feature complete. Test doubles are excluded.

| Operation | Method and route | App reference |
| --- | --- | --- |
| `account.getAccount` | `GET /api/customer/account` | [`customer-data-runtime.ts`](../../../../apps/deskohub-mobile/src/customer-api/customer-data-runtime.ts) |
| `account.getSavedCards` | `GET /api/customer/account/saved-cards` | [`saved-cards.ts`](../../../../apps/deskohub-mobile/src/customer-api/saved-cards.ts) |
| `account.startSavedCardEnrollment` | `POST /api/customer/account/saved-cards/enrollments` | [`saved-cards.ts`](../../../../apps/deskohub-mobile/src/customer-api/saved-cards.ts) |
| `account.verifySavedCardEnrollment` | `POST /api/customer/account/saved-cards/enrollments/verify` | [`saved-cards.ts`](../../../../apps/deskohub-mobile/src/customer-api/saved-cards.ts) |
| `account.removeSavedCard` | `POST /api/customer/account/saved-cards/remove` | [`saved-cards.ts`](../../../../apps/deskohub-mobile/src/customer-api/saved-cards.ts) |
| `account.updateProfile` | `PUT /api/customer/account/profile` | [`profile-save.ts`](../../../../apps/deskohub-mobile/src/account/profile/profile-save.ts) |
| `account.updateLocale` | `PUT /api/customer/account/locale` | [`language-save.ts`](../../../../apps/deskohub-mobile/src/account/language/language-save.ts) |
| `account.completeProfile` | `POST /api/customer/account/profile` | [`profile-save.ts`](../../../../apps/deskohub-mobile/src/account/profile/profile-save.ts) |
| `account.uploadAvatar` | `PUT /api/customer/account/avatar` | [`avatar-action.ts`](../../../../apps/deskohub-mobile/src/account/profile/avatar/avatar-action.ts) |
| `account.removeAvatar` | `DELETE /api/customer/account/avatar` | [`avatar-action.ts`](../../../../apps/deskohub-mobile/src/account/profile/avatar/avatar-action.ts) |
| `account.listPasskeys` | `GET /api/customer/account/passkeys` | [`passkeys.ts`](../../../../apps/deskohub-mobile/src/account/security/passkeys.ts) |
| `account.listAssistantConnections` | `GET /api/customer/account/assistant-connections` | [`connected-assistants.ts`](../../../../apps/deskohub-mobile/src/account/assistants/connected-assistants.ts) |
| `account.getMarketingPreferences` | `GET /api/customer/account/marketing-preferences` | [`marketing-preferences.ts`](../../../../apps/deskohub-mobile/src/account/legal/marketing-preferences.ts) |
| `account.saveMarketingPreferences` | `PUT /api/customer/account/marketing-preferences` | [`marketing-preferences.ts`](../../../../apps/deskohub-mobile/src/account/legal/marketing-preferences.ts) |
| `account.syncAnalyticsConsent` | `POST /api/customer/account/analytics-consent` | [`account-consent-sync.ts`](../../../../apps/deskohub-mobile/src/consent/account-consent-sync.ts) |
| `account.getAnalyticsPreference` | `GET /api/customer/account/analytics-preference` | [`analytics-preference.ts`](../../../../apps/deskohub-mobile/src/account/legal/analytics-preference.ts) |
| `account.saveAnalyticsPreference` | `PUT /api/customer/account/analytics-preference` | [`analytics-preference.ts`](../../../../apps/deskohub-mobile/src/account/legal/analytics-preference.ts) |
| `account.getReferrals` | `GET /api/customer/account/referrals` | [`referrals.ts`](../../../../apps/deskohub-mobile/src/account/referrals/referrals.ts) |
| `account.acknowledgeSignupReferral` | `POST /api/customer/account/referrals/signup-acknowledgement` | [`signup-referral.ts`](../../../../apps/deskohub-mobile/src/account/profile/signup-referral.ts) |
| `account.getDataExport` | `GET /api/customer/account/data-export` | [`data-export.ts`](../../../../apps/deskohub-mobile/src/account/legal/data-export.ts) |
| `account.requestDeletion` | `POST /api/customer/account/deletion` | [`account-deletion.ts`](../../../../apps/deskohub-mobile/src/account/danger/account-deletion.ts) |
| `reservations.listReservations` | `GET /api/customer/reservations` | [`reservations-list-state.ts`](../../../../apps/deskohub-mobile/src/account/reservations/reservations-list-state.ts) |
| `reservations.listInvitedReservations` | `GET /api/customer/reservations/invitations` | [`invited-reservations.ts`](../../../../apps/deskohub-mobile/src/account/reservations/invited-reservations.ts) |
| `reservations.getEstablishment` | `GET /api/customer/reservations/establishment` | [`establishment.ts`](../../../../apps/deskohub-mobile/src/account/reservations/establishment.ts) |
| `reservations.getReservationStatus` | `GET /api/customer/reservations/:orderId/status` | [`order-status-state.ts`](../../../../apps/deskohub-mobile/src/account/reservations/order-status-state.ts) |
| `reservations.reopenPaymentPage` | `POST /api/customer/reservations/:orderId/payment-page` | [`payment-recovery.ts`](../../../../apps/deskohub-mobile/src/account/reservations/payment-recovery.ts) |
| `reservations.retryPayment` | `POST /api/customer/reservations/:orderId/payment-retry` | [`payment-recovery.ts`](../../../../apps/deskohub-mobile/src/account/reservations/payment-recovery.ts) |
| `reservations.getWithdrawalQuote` | `GET /api/customer/reservations/:orderId/withdrawal` | [`withdrawal-offer.tsx`](../../../../apps/deskohub-mobile/src/account/reservations/withdrawal-offer.tsx) |
| `reservations.withdrawFromReservation` | `POST /api/customer/reservations/:orderId/withdrawal` | [`withdrawal-screen-state.ts`](../../../../apps/deskohub-mobile/src/account/reservations/withdrawal-screen-state.ts) |
| `reservations.getReservationAccess` | `GET /api/customer/reservations/:orderId/access` | [`access-screen-state.ts`](../../../../apps/deskohub-mobile/src/account/reservations/access-screen-state.ts) |
| `reservations.resendInvitation` | `POST /api/customer/reservations/:orderId/invitees/:inviteeId/invitation` | [`order-people.ts`](../../../../apps/deskohub-mobile/src/account/reservations/order-people.ts) |
| `reservations.getPostOrderInvoiceLink` | `GET /api/customer/reservations/:orderId/invoice-access` | [`post-order-invoice.ts`](../../../../apps/deskohub-mobile/src/account/reservations/post-order-invoice.ts) |
| `reservations.getReservationInvoice` | `GET /api/customer/reservations/:orderId/invoice` | [`invoice-share.ts`](../../../../apps/deskohub-mobile/src/account/reservations/invoice-share.ts) |
| `booking.listOfferings` | `GET /api/customer/booking/offerings` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `booking.getAvailability` | `GET /api/customer/booking/availability` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `booking.getMeetingRoomStartTimes` | `GET /api/customer/booking/availability/meeting-room-start-times` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `booking.getMeetingRoomUnavailableDates` | `GET /api/customer/booking/availability/meeting-room-dates` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `booking.getQuote` | `GET /api/customer/booking/quote` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `booking.listLegalDocuments` | `GET /api/customer/booking/legal-documents` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `booking.createCheckout` | `POST /api/customer/booking/checkouts` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `booking.applyCheckoutDiscountCode` | `POST /api/customer/booking/checkouts/discount-code` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `booking.clearCheckoutDiscountCode` | `POST /api/customer/booking/checkouts/discount-code/clear` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `booking.acceptCheckoutPriceChange` | `POST /api/customer/booking/checkouts/price-acceptance` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `booking.submitCheckout` | `POST /api/customer/booking/checkouts/submit` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `invoices.listInvoices` | `GET /api/customer/invoices` | [`invoices-state.ts`](../../../../apps/deskohub-mobile/src/account/invoices/invoices-state.ts) |
| `invoices.getInvoicePdf` | `GET /api/customer/invoices/:invoiceId/pdf` | [`invoices-state.ts`](../../../../apps/deskohub-mobile/src/account/invoices/invoices-state.ts) |
| `invoices.getCorrectiveDocumentPdf` | `GET /api/customer/invoices/:invoiceId/corrective-document/pdf` | [`invoices-state.ts`](../../../../apps/deskohub-mobile/src/account/invoices/invoices-state.ts) |
| `invoices.getPartialCreditPdf` | `GET /api/customer/invoices/:invoiceId/credit-notes/:creditNoteId/pdf` | [`invoices-state.ts`](../../../../apps/deskohub-mobile/src/account/invoices/invoices-state.ts) |
| `companies.lookupCompany` | `GET /api/customer/companies/:companyId` | [`company-lookup-request.ts`](../../../../apps/deskohub-mobile/src/company-lookup/company-lookup-request.ts) |
| `passes.listPassOffers` | `GET /api/customer/passes/catalog` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.getUnlimitedAutoRenewals` | `GET /api/customer/passes/auto-renewals` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.cancelUnlimitedAutoRenewal` | `POST /api/customer/passes/:orderId/auto-renewal/cancel` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.listPasses` | `GET /api/customer/passes` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.getPassBookingOptions` | `GET /api/customer/passes/options` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.getUnlimitedAccess` | `GET /api/customer/passes/:passId/access` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.getReservationPassFunding` | `GET /api/customer/passes/reservation-funding` | No direct method call found |
| `passes.resendPassInvitation` | `POST /api/customer/passes/:passId/invitation` | [`pass-reads.ts`](../../../../apps/deskohub-mobile/src/passes/pass-reads.ts) |
| `passes.getUnlimitedStartDates` | `GET /api/customer/passes/unlimited/start-dates` | [`pass-purchase-requests.ts`](../../../../apps/deskohub-mobile/src/passes/purchase/pass-purchase-requests.ts) |
| `passes.beginPassPurchase` | `POST /api/customer/passes/purchases` | [`pass-purchase-requests.ts`](../../../../apps/deskohub-mobile/src/passes/purchase/pass-purchase-requests.ts) |
| `passes.getPassPurchaseStatus` | `GET /api/customer/passes/purchases/:orderId` | [`pass-purchase-status-state.ts`](../../../../apps/deskohub-mobile/src/passes/purchase/status/pass-purchase-status-state.ts) |
| `passes.submitPassPurchase` | `POST /api/customer/passes/purchases/:orderId/payment` | [`pass-purchase-requests.ts`](../../../../apps/deskohub-mobile/src/passes/purchase/pass-purchase-requests.ts) |
| `passes.updatePassPurchasePrice` | `PATCH /api/customer/passes/purchases/:orderId/price` | [`pass-purchase-requests.ts`](../../../../apps/deskohub-mobile/src/passes/purchase/pass-purchase-requests.ts) |
| `teamTable.listOfferings` | `GET /api/customer/booking/team-table/offerings` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `teamTable.getAvailability` | `GET /api/customer/booking/team-table/availability` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `teamTable.getSlots` | `GET /api/customer/booking/team-table/slots` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `teamTable.getQuote` | `GET /api/customer/booking/team-table/quote` | [`booking-queries.ts`](../../../../apps/deskohub-mobile/src/booking/data/booking-queries.ts) |
| `teamTable.createCheckout` | `POST /api/customer/booking/team-table/checkouts` | [`checkout-commands.ts`](../../../../apps/deskohub-mobile/src/booking/checkout/checkout-commands.ts) |
| `teamTable.getStatus` | `GET /api/customer/reservations/:orderId/team-table/status` | [`order-status-state.ts`](../../../../apps/deskohub-mobile/src/account/reservations/order-status-state.ts) |
| `teamTable.addInvitees` | `POST /api/customer/reservations/:orderId/invitations` | [`team-table-invitees.ts`](../../../../apps/deskohub-mobile/src/account/reservations/team-table-invitees.ts) |
| `auth.getSession` | `GET /api/auth/get-session` | [`native-auth.service.ts`](../../../../apps/deskohub-mobile/src/auth/native-auth.service.ts) |
| `auth.signOut` | `POST /api/auth/sign-out` | [`native-auth.service.ts`](../../../../apps/deskohub-mobile/src/auth/native-auth.service.ts) |
| `auth.updatePasskey` | `POST /api/auth/passkey/update-passkey` | [`passkeys.ts`](../../../../apps/deskohub-mobile/src/account/security/passkeys.ts) |
| `auth.deletePasskey` | `POST /api/auth/passkey/delete-passkey` | [`passkeys.ts`](../../../../apps/deskohub-mobile/src/account/security/passkeys.ts) |
| `auth.deleteConsent` | `POST /api/auth/oauth2/delete-consent` | [`connected-assistants.ts`](../../../../apps/deskohub-mobile/src/account/assistants/connected-assistants.ts) |

## Customer tools

Read the [remote catalog](../../../../packages/workspace-backend/src/features/agent-tools/customer-agent-catalog.ts), [registration filter](../../../../packages/workspace-domain/src/features/agent-tools/agent-tool-metadata.ts) and [browser tools](../../../../apps/deskohub-workspace/features/agent-tools/webmcp) together. The same tool name can have different effects by client.

| Tool | Remote MCP | Browser WebMCP |
| --- | --- | --- |
| `list_offerings`, `check_availability`, `get_quote` | Public booking reads. Pass-funded quotes require additional authority | Public site reads, signed-in preparation for pass quotes |
| `show_booking` | Interactive booking view when supported | Excluded by the view filter |
| `start_reservation` | Authorized hold and web checkout, or prefilled link only for ChatGPT | Signed-in remote hold is outside the public site tool set |
| `prepare_reservation` | No remote registration | Mounted reservation form, prepares customer review |
| `get_reservation_status`, `list_my_reservations` | Signed-in reservation reads | No equivalent signed-in registration |
| `open_account_action` | Public navigation only. Returns a localized static link and instructions for public resources and account settings. No session data | Public read registration |
| `open_booking_action`, `open_reservation_action` | Scoped navigation with `reservations:create` or `reservations:read` respectively. The website checks ownership and requires confirmation | No registration |
| `open_pass_action` | Pass management grant, pass availability and checkout-capable clients. Returns guidance without accepting invitations, spending entries or charging a card | No registration |
| `open_billing` | Signed-in link to Billing on clients that admit checkout. No card data or payment authority. | No registration |
| `open_subscription` | Scoped status read and customer handoffs. Requires a client that admits checkout. Only enrollment requires both sales gates. Handoffs report `customer_action_required` | No registration |
| `list_passes`, `show_pass_access`, `start_pass_purchase` | Pass gate and grants. Purchase excluded for ChatGPT | Signed-in browser pass tools, conditional on the pass catalog |

All `open_*` actions above are limited to clients admitting checkout. The [tool dispatcher](../../../../packages/workspace-backend/src/features/agent-tools/customer-actions.tool.ts) takes the operation names from the [account](../../../../packages/workspace-ports/src/account.ts), [booking](../../../../packages/workspace-ports/src/booking.ts), [pass and public resource](../../../../packages/workspace-ports/src/handoffs.ts) bindings. Read the advertised input schema for the allowed names.

## Customer CLI

Use `dhw customer --help` and `dhw customer <group> --help` to discover the same browser actions. For example, `dhw customer passes resend-gift --json` returns `customer_action_required`, the destination and an instruction. The customer's session remains in their browser. Staff authentication is separate.

[Discovery](../../../../apps/dhw/src/discovery.command.ts) calls the public MCP endpoint with `customer offerings`, `customer availability` and `customer quote`. Use `--schema` for the argument contract and `--input` for a JSON object.

`dhw customer billing` links to the signed-in Billing page. `dhw customer checkout <space>` starts a browser handoff for a reservation, and `dhw customer checkout status` opens reservation history. [Subscription commands](../../../../apps/dhw/src/customer.command.ts) return a browser handoff for `customer subscriptions start`, `customer subscriptions status`, `customer subscriptions cancel-renewal` and `customer subscriptions change-card`. None use the staff session or report a successful change.

## Staff operations, MCP and CLI

For protected website workflows use `admin_open_staff_workflow` after administrator verification or `dhw staff <group> <operation>`. The resulting instructions require further action. A direct tool or command in the table below still uses its existing staff API. See the [administration matrix](workspace-admin-parity.md) for workflow destinations and boundaries.

The operation reference identifies the [shared administration contract](../../../../packages/workspace-admin-api/src/workspace-admin-http-api.ts). Tool names come from [administrationOperationTools](../../../../packages/workspace-backend/src/features/administration-agent-tools/administration-agent-tools.ts). The final column gives the matching [dhw command](../../../../apps/dhw/src/command.ts) without the `dhw` prefix. A slash separates alternatives. Read the [CLI client](../../../../apps/dhw/src/api/workspace-admin-api-client.service.ts) for flags, prerequisites and follow-up reads. Paths omit `/api/v1/cli`.

| Operation or variant | Method and path | Admin MCP | dhw |
| --- | --- | --- | --- |
| `administration.getOverview` | `GET /overview` | `admin_get_overview` | `overview` |
| `administration.getReservationActivity` | `GET /overview/reservation-activity` | `admin_get_reservation_activity` | `reservations activity` |
| `administration.listReservations` | `GET /reservations` | `admin_list_reservations` | `reservations list` |
| `administration.getReservationAudit` | `GET /reservations/:reservationId/audit` | `admin_get_reservation_audit` | `reservations audit` |
| `administration.getReservation` | `GET /reservations/:reservationId` | `admin_get_reservation` | `reservations get` |
| `administration.cancelReservation` | `POST /reservations/:reservationId/cancellation` | `admin_cancel_reservation` | `reservations cancel` |
| `administration.restoreReservation` | `POST /reservations/:reservationId/restoration` | `admin_restore_reservation` | `reservations restore` |
| `administration.retryReservationWithdrawal` | `POST /reservations/:reservationId/withdrawal/retry` | `admin_retry_reservation_withdrawal` | `reservations retry-withdrawal` |
| `administration.listHeldPassWithdrawals` | `GET /passes/held-withdrawals` | `admin_list_held_pass_withdrawals` | `passes held-withdrawals` |
| `administration.listHeldPassChanges` | `GET /passes/held-changes` | `admin_list_held_pass_changes` | `passes held-changes` |
| `administration.retryPassWithdrawal` | `POST /passes/:passId/withdrawal/retry` | `admin_retry_pass_withdrawal` | `passes retry-withdrawal` |
| `administration.mutateReservationAccess.retry-failed` | `POST /reservations/:reservationId/access` | `admin_reservation_access_retry_failed` | `reservations retry-access` |
| `administration.mutateReservationAccess.reissue` | `POST /reservations/:reservationId/access` | `admin_reservation_access_reissue` | `reservations refresh-access` |
| `administration.mutateReservationAccess.confirm-provider-credential-removed` | `POST /reservations/:reservationId/access` | `admin_reservation_access_confirm_provider_credential_removed` | `reservations reconcile-access` |
| `administration.findReservation` | `GET /reservations/find` | `admin_find_reservation` | `reservations find` |
| `administration.listBookings` | `GET /bookings` | `admin_list_bookings` | `bookings list` |
| `administration.getBooking` | `GET /bookings/:bookingId` | `admin_get_booking` | `bookings get` |
| `administration.listOrders` | `GET /orders` | `admin_list_orders` | `orders list` |
| `administration.getOrder` | `GET /orders/:orderId` | `admin_get_order` | `orders get` |
| `administration.listOperations` | `GET /operations` | `admin_list_operations` | `operations list` |
| `administration.getOperation` | `GET /operations/:operationId` | `admin_get_operation` | `operations get` |
| `administration.listCustomers` | `GET /customers` | `admin_list_customers` | `customers list` |
| `administration.searchCustomers` | `GET /customers/search` | `admin_search_customers` | `customers search` |
| `administration.getCustomer` | `GET /customers/:customerId` | `admin_get_customer` | `customers get` |
| `administration.getCustomerReservationActivity` | `GET /customers/:customerId/reservation-activity` | `admin_get_customer_reservation_activity` | `customers activity` |
| `administration.listCustomerReservations` | `GET /customers/:customerId/reservations` | `admin_list_customer_reservations` | `customers reservations` |
| `administration.getDiscountDashboard` | `GET /discounts` | `admin_get_discount_dashboard` | `discounts list` / `codes list` / `vouchers list` / `sales list` |
| `administration.listDiscountGroups` | `GET /discount-groups` | `admin_list_discount_groups` | `discounts groups` |
| `administration.getDiscountCode` | `GET /codes/:codeId` | `admin_get_discount_code` | `codes get` |
| `administration.getVoucher` | `GET /vouchers/:voucherId` | `admin_get_voucher` | `vouchers get` |
| `administration.listInvoices` | `GET /invoices` | `admin_list_invoices` | `invoices list` |
| `administration.getInvoice` | `GET /invoices/:invoiceId` | `admin_get_invoice` | `invoices get` |
| `administration.getInvoicePdf` | `GET /invoices/:invoiceId/pdf` | `admin_get_invoice_pdf` | `invoices download` |
| `administration.getInvoiceCorrectiveDocumentPdf` | `GET /invoices/:invoiceId/corrective-document/pdf` | `admin_get_invoice_corrective_document_pdf` | `invoices download` |
| `administration.getInvoicePartialCreditPdf` | `GET /invoices/:invoiceId/credit-notes/:creditNoteId/pdf` | `admin_get_invoice_partial_credit_pdf` | `invoices download` |
| `administration.getInvoiceCreationDefaults` | `GET /invoices/creation-defaults` | `admin_get_invoice_creation_defaults` | `invoices defaults` |
| `administration.previewInvoice` | `POST /invoices/preview` | `admin_preview_invoice` | `invoices preview` |
| `administration.createInvoice` | `POST /invoices` | `admin_create_invoice` | `invoices create` |
| `administration.createStandaloneAccessCode` | `POST /access-codes` | `admin_create_standalone_access_code` | `access-codes create` |
| `administration.resendInvoice` | `POST /invoices/:invoiceId/resend` | `admin_resend_invoice` | `invoices resend` |
| `administration.cancelInvoice` | `POST /invoices/:invoiceId/cancellation` | `admin_cancel_invoice` | `invoices cancel` |
| `administration.creditInvoice` | `POST /invoices/:invoiceId/credit-notes` | `admin_credit_invoice` | `invoices credit` |
| `administration.archiveInvoice` | `POST /invoices/:invoiceId/archive` | `admin_archive_invoice` | `invoices archive` |
| `administration.markInvoicePaid` | `POST /invoices/:invoiceId/payment` | `admin_mark_invoice_paid` | `invoices mark-paid` |
| `administration.listSessions` | `GET /sessions` | `admin_list_sessions` | `sessions list` |
| `administration.mutateDiscounts.create-discount` | `POST /discounts/mutations` | `admin_discounts_create_discount` | `discounts create percentage` / `discounts create fixed` |
| `administration.mutateDiscounts.update-discount` | `POST /discounts/mutations` | `admin_discounts_update_discount` | `discounts update percentage` / `discounts update fixed` |
| `administration.mutateDiscounts.delete-discount` | `POST /discounts/mutations` | `admin_discounts_delete_discount` | `discounts delete` |
| `administration.mutateDiscounts.create-code` | `POST /discounts/mutations` | `admin_discounts_create_code` | `codes create existing` / `codes create percentage` / `codes create fixed` |
| `administration.mutateDiscounts.create-customer-code` | `POST /discounts/mutations` | `admin_discounts_create_customer_code` | `codes create existing` / `codes create percentage` / `codes create fixed` |
| `administration.mutateDiscounts.update-code` | `POST /discounts/mutations` | `admin_discounts_update_code` | `codes update` |
| `administration.mutateDiscounts.delete-code` | `POST /discounts/mutations` | `admin_discounts_delete_code` | `codes delete` |
| `administration.mutateDiscounts.add-code-customer` | `POST /discounts/mutations` | `admin_discounts_add_code_customer` | `codes add-customer` |
| `administration.mutateDiscounts.remove-code-customer` | `POST /discounts/mutations` | `admin_discounts_remove_code_customer` | `codes remove-customer` |
| `administration.mutateDiscounts.make-code-unrestricted` | `POST /discounts/mutations` | `admin_discounts_make_code_unrestricted` | `codes make-unrestricted` |
| `administration.mutateDiscounts.create-voucher` | `POST /discounts/mutations` | `admin_discounts_create_voucher` | `vouchers create` |
| `administration.mutateDiscounts.create-customer-voucher` | `POST /discounts/mutations` | `admin_discounts_create_customer_voucher` | `vouchers create` |
| `administration.mutateDiscounts.update-voucher` | `POST /discounts/mutations` | `admin_discounts_update_voucher` | `vouchers update` |
| `administration.mutateDiscounts.delete-voucher` | `POST /discounts/mutations` | `admin_discounts_delete_voucher` | `vouchers delete` |
| `administration.mutateDiscounts.add-voucher-customer` | `POST /discounts/mutations` | `admin_discounts_add_voucher_customer` | `vouchers add-customer` |
| `administration.mutateDiscounts.remove-voucher-customer` | `POST /discounts/mutations` | `admin_discounts_remove_voucher_customer` | `vouchers remove-customer` |
| `administration.mutateDiscounts.make-voucher-unrestricted` | `POST /discounts/mutations` | `admin_discounts_make_voucher_unrestricted` | `vouchers make-unrestricted` |
| `administration.mutateDiscounts.set-customer-discount-group` | `POST /discounts/mutations` | `admin_discounts_set_customer_discount_group` | `customers set-discount-group` / `customers clear-discount-group` |
| `administration.renameSession` | `PATCH /sessions/:sessionId` | `admin_rename_session` | `sessions rename` |
| `administration.revokeSession` | `DELETE /sessions/:sessionId` | `admin_revoke_session` | `sessions revoke` |
| `campaigns.listCampaignAudiences` | `GET /campaign-audiences` | `admin_list_campaign_audiences` | `campaigns audiences list` |
| `campaigns.getCampaignAudience` | `GET /campaign-audiences/:audienceId` | `admin_get_campaign_audience` | `campaigns audiences show` |
| `campaigns.createCampaignAudience` | `POST /campaign-audiences` | `admin_create_campaign_audience` | `campaigns audiences create` |
| `campaigns.updateCampaignAudience` | `PATCH /campaign-audiences/:audienceId` | `admin_update_campaign_audience` | `campaigns audiences update` |
| `campaigns.archiveCampaignAudience` | `POST /campaign-audiences/:audienceId/archive` | `admin_archive_campaign_audience` | `campaigns audiences archive` |
| `campaigns.unarchiveCampaignAudience` | `POST /campaign-audiences/:audienceId/unarchive` | `admin_unarchive_campaign_audience` | `campaigns audiences unarchive` |
| `campaigns.deleteCampaignAudience` | `DELETE /campaign-audiences/:audienceId` | `admin_delete_campaign_audience` | `campaigns audiences delete` |
| `campaigns.listCampaignTemplates` | `GET /campaign-templates` | `admin_list_campaign_templates` | `campaigns templates list` |
| `campaigns.previewCampaignTemplate` | `POST /campaign-templates/:templateKey/preview` | `admin_preview_campaign_template` | `campaigns templates preview` |
| `campaigns.listCampaigns` | `GET /campaigns` | `admin_list_campaigns` | `campaigns list` |
| `campaigns.getCampaign` | `GET /campaigns/:campaignId` | `admin_get_campaign` | `campaigns show` |
| `campaigns.getCampaignEditorContent` | `GET /campaigns/:campaignId/editor-content` | `admin_get_campaign_editor_content` | `campaigns content` |
| `campaigns.createCampaign` | `POST /campaigns` | `admin_create_campaign` | `campaigns create` |
| `campaigns.updateCampaign` | `PATCH /campaigns/:campaignId` | `admin_update_campaign` | `campaigns update` |
| `campaigns.duplicateCampaign` | `POST /campaigns/:campaignId/duplicate` | `admin_duplicate_campaign` | `campaigns duplicate` |
| `campaigns.deleteCampaign` | `DELETE /campaigns/:campaignId` | `admin_delete_campaign` | `campaigns delete` |
| `campaigns.previewCampaignRecipients` | `GET /campaigns/:campaignId/recipients` | `admin_preview_campaign_recipients` | `campaigns recipients` |
| `campaigns.getCampaignSettings` | `GET /campaigns/settings` | `admin_get_campaign_settings` | `campaigns settings` |
| `campaigns.testSendCampaign` | `POST /campaigns/:campaignId/test-send` | `admin_test_send_campaign` | `campaigns test-send` |
| `campaigns.sendCampaign` | `POST /campaigns/:campaignId/send` | `admin_send_campaign` | `campaigns send` |
| `campaigns.retryCampaign` | `POST /campaigns/:campaignId/retry` | `admin_retry_campaign` | `campaigns retry` |
| `campaigns.getCampaignSendStatus` | `GET /campaigns/:campaignId/status` | `admin_get_campaign_send_status` | `campaigns status` |
| `automations.getAutomation` | `GET /automations/:campaignId/flow` | `admin_get_automation` | `automations show` / `automations flow get` |
| `automations.updateAutomationFlow` | `PUT /automations/:campaignId/flow` | `admin_update_automation_flow` | `automations flow set` |
| `automations.dryRunAutomation` | `POST /automations/:campaignId/dry-run` | `admin_dry_run_automation` | `automations dry-run` |
| `automations.getAutomationDryRun` | `GET /automation-dry-runs/:previewId` | `admin_get_automation_dry_run` | `automations dry-run` |
| `automations.activateAutomation` | `POST /automations/:campaignId/activate` | `admin_activate_automation` | `automations activate` |
| `automations.pauseAutomation` | `POST /automations/:campaignId/pause` | `admin_pause_automation` | `automations pause` |
| `automations.resumeAutomation` | `POST /automations/:campaignId/resume` | `admin_resume_automation` | `automations resume` |
| `automations.archiveAutomation` | `POST /automations/:campaignId/archive` | `admin_archive_automation` | `automations archive` |
| `automations.listAutomationVersions` | `GET /automations/:campaignId/versions` | `admin_list_automation_versions` | `automations versions` |
| `automations.getAutomationVersion` | `GET /automations/:campaignId/versions/:versionNumber` | `admin_get_automation_version` | `automations versions` |
| `automations.getAutomationRunStats` | `GET /automations/:campaignId/runs/stats` | `admin_get_automation_run_stats` | `automations stats` |
| `automations.listAutomationRuns` | `GET /automations/:campaignId/runs` | `admin_list_automation_runs` | `automations runs` |
| `automations.getAutomationRun` | `GET /automation-runs/:runId` | `admin_get_automation_run` | `automations run` |
| `automations.previewCalendarExpression` | `POST /calendar-expressions/preview` | `admin_preview_calendar_expression` | `calendar describe` |
| `automations.getAutomationEngineHealth` | `GET /automations/engine-health` | `admin_get_automation_engine_health` | `automations engine-health` |
| `administrators.listAdministrators` | `GET /administrators` | `admin_list_administrators` | `administrators list` |
| `administrators.grantAdministrator` | `POST /administrators` | `admin_grant_administrator` | `administrators grant` |
| `administrators.revokeAdministrator` | `DELETE /administrators/:accountId` | `admin_revoke_administrator` | `administrators revoke` |

The CLI also has `version`, `update`, `api info` and `auth`. The CLI bootstrap operations below are outside the derived administration MCP catalog. Session management after sign-in appears above.

| CLI API operation | Method and path |
| --- | --- |
| `cli.getInfo` | `GET /info` |
| `cli.startAuthentication` | `POST /auth` |
| `cli.getAuthenticationStatus` | `GET /status` |
| `cli.exchangeGrant` | `POST /grant` |
| `cli.getCurrentSession` | `GET /session` |

## Refresh the index

Use Bun from the repository root with installed dependencies. Compare the output with the tables when changing contracts. For each new operation, trace the implementation and caller and update the journey matrix. Check command flags and authorization separately.

```ts
import { WorkspaceRpcs } from "./packages/workspace-rpc/src/workspace-rpcs"
import { CustomerAuthApi } from "./packages/workspace-customer-api/src/customer-auth-api"
import { WorkspaceCustomerApiWithTeamTable } from "./packages/workspace-customer-api/src/workspace-customer-api"
import { WorkspaceAdminApi } from "./packages/workspace-admin-api/src/workspace-admin-http-api"
import { administrationOperationTools } from "./packages/workspace-backend/src/features/administration-agent-tools/administration-agent-tools"
import { dhwCommand } from "./apps/dhw/src/command"

console.log([...WorkspaceRpcs.requests.keys()].sort().join("\n"))
for (const api of [WorkspaceCustomerApiWithTeamTable, CustomerAuthApi, WorkspaceAdminApi]) {
  for (const group of Object.values(api.groups)) {
    for (const [member, endpoint] of Object.entries(group.endpoints)) {
      console.log(group.identifier, member, endpoint.method, endpoint.path)
    }
  }
}
for (const tool of administrationOperationTools) console.log(tool.reference, tool.name)
function walk(command, prefix = []) {
  const path = [...prefix, command.name]
  const children = command.subcommands.flatMap(group => group.commands)
  if (!children.length) console.log(path.join(" "))
  for (const child of children) walk(child, path)
}
walk(dhwCommand)
```
