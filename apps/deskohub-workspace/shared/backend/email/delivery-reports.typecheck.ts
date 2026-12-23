import type { EmailDeliveryId } from "@deskohub/email";
import type {
  DeliveryReportEventId,
  ReportedEmailId,
} from "./delivery-reports";

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertFalse<Value extends false> = Value;
type AssertTrue<Value extends true> = Value;

export type RawStringIsNotDeliveryReportEventId = AssertFalse<
  IsAssignable<string, DeliveryReportEventId>
>;
export type RawStringIsNotReportedEmailId = AssertFalse<
  IsAssignable<string, ReportedEmailId>
>;
export type ReportedEmailIdIsNotEventId = AssertFalse<
  IsAssignable<ReportedEmailId, DeliveryReportEventId>
>;
export type DeliveryReportEventIdIsNotEmailId = AssertFalse<
  IsAssignable<DeliveryReportEventId, ReportedEmailId>
>;
export type DeliveryReportEventIdIsNotDeliveryId = AssertFalse<
  IsAssignable<DeliveryReportEventId, EmailDeliveryId>
>;
export type ReportedEmailIdIsAnEmailDeliveryId = AssertTrue<
  IsAssignable<ReportedEmailId, EmailDeliveryId>
>;
export type GenericDeliveryIdIsNotReportedEmailId = AssertFalse<
  IsAssignable<EmailDeliveryId, ReportedEmailId>
>;
