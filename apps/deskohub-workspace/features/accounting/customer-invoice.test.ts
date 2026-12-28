import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { correctiveDocumentIdSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { serializeCsv } from "@/shared/utils/csv";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { correctiveDocumentNumberSchema } from "./corrective-document";
import {
  type CustomerInvoiceStatus,
  type CustomerInvoiceSummary,
  getCustomerInvoiceCsvColumns,
  getCustomerInvoiceStatus,
  getCustomerInvoiceStatusLabel,
  getCustomerInvoiceSummary,
  getInvoicedReservation,
} from "./customer-invoice";
import { type InvoiceDocument, isLineItemInvoiceDocument } from "./invoice";
import {
  makeCoworkInvoiceDocument,
  makeMeetingRoomInvoiceDocument,
  makeOfficeInvoiceDocument,
  makeTestManualInvoiceDocument,
} from "./invoice.test-utils";
import type { InvoiceCancellationFact } from "./invoice-cancellation";
import type { RecordedInvoicePayment } from "./invoice-payment";
import { getInvoiceTotal } from "./invoice-settlement";
import { invoiceIdSchema } from "./manual-invoice";

const date = plainDateStringSchema.make;
const invoiceId = invoiceIdSchema.make("018f47d2-8f7c-7c5e-9f9a-6ef21f90cb31");
const issuedAt = Temporal.Instant.from("2026-08-20T10:00:00Z");

const reservationId = workspaceReservationIdSchema.make(
  "019edbcf-5026-7ecc-821b-eda46998eaaa"
);

const summarize = (
  document: InvoiceDocument,
  today = date("2026-08-25"),
  invoice: {
    readonly workspaceReservationId?: string | null;
    readonly recordedPayment?: RecordedInvoicePayment | null;
    readonly cancellation?: InvoiceCancellationFact | null;
    readonly partialCredits?: readonly {
      readonly id: ReturnType<typeof correctiveDocumentIdSchema.make>;
      readonly documentNumber: ReturnType<
        typeof correctiveDocumentNumberSchema.make
      >;
      readonly issuedAt: Temporal.Instant;
      readonly creditedAmount: string;
      readonly currency: "CZK";
      readonly cause: "partial_credit" | "customer_withdrawal";
    }[];
  } = {}
) =>
  getCustomerInvoiceSummary(
    {
      id: invoiceId,
      workspaceReservationId: invoice.workspaceReservationId ?? null,
      issuedAt,
      document,
      recordedPayment: invoice.recordedPayment ?? null,
      cancellation: invoice.cancellation ?? null,
      partialCredits: invoice.partialCredits,
    },
    today
  );

const correctiveDocumentNumber =
  correctiveDocumentNumberSchema.make("WS-OD-2026-000003");
const cancellation: InvoiceCancellationFact = {
  cancelledAt: Temporal.Instant.from("2026-08-28T10:00:00Z"),
  cause: "reservation_cancellation",
  correctiveDocumentNumber,
};

const dueManual = makeTestManualInvoiceDocument("en-US", "450.50", {
  status: "due",
  date: date("2026-09-01"),
});

describe("customer invoice summary", () => {
  test("reads a reservation invoice as paid at its quoted total", () => {
    const document = makeCoworkInvoiceDocument("en-US");

    expect(
      summarize(document, date("2026-08-25"), {
        workspaceReservationId: reservationId,
      })
    ).toEqual({
      id: invoiceId,
      invoiceNumber: document.invoiceNumber,
      workspaceReservationId: reservationId,
      issuedOn: date("2026-08-20"),
      total: getInvoiceTotal(document),
      creditedTotal: {
        amount: "0.00",
        currency: getInvoiceTotal(document).currency,
      },
      remainingTotal: getInvoiceTotal(document),
      paymentStatus: "paid",
      dueDate: null,
      cancellation: null,
      partialCredits: [],
      reservation: getInvoicedReservation(document),
    });
  });

  test("marks a cancelled invoice cancelled in place of its payment status, with its corrective document", () => {
    const summary = summarize(dueManual, date("2026-09-02"), { cancellation });

    expect(summary.cancellation).toEqual({ correctiveDocumentNumber });
    expect(summary.paymentStatus).toBe("overdue");
    expect(summary.dueDate).toBeNull();
    expect(summarize(dueManual, date("2026-09-02")).dueDate).toBe(
      date("2026-09-01")
    );
    expect(getCustomerInvoiceStatus(summary)).toBe("cancelled");
    expect(getCustomerInvoiceStatus(summarize(dueManual))).toBe("issued");
  });

  test("reads an overdue invoice as paid once its payment is recorded", () => {
    const afterDueDate = date("2026-09-02");
    const summary = summarize(dueManual, afterDueDate, {
      recordedPayment: { paidOn: date("2026-09-02") },
    });

    expect(summarize(dueManual, afterDueDate).paymentStatus).toBe("overdue");
    expect(getCustomerInvoiceStatus(summary)).toBe("paid");
    expect(summary.dueDate).toBeNull();
  });

  test("keeps the exact total of a manual invoice, which invoices no reservation", () => {
    const summary = summarize(dueManual);

    expect(summary.total).toEqual({
      amount: dueManual.total,
      currency: dueManual.currency,
    });
    expect(summary.workspaceReservationId).toBeNull();
  });

  test("writes a large manual total as plain decimal text", () => {
    const large = makeTestManualInvoiceDocument("en-US", "10000000000000000");

    expect(summarize(large).total.amount).toBe("10000000000000000");
  });

  test.each([
    ["2026-08-31", "issued"],
    ["2026-09-01", "due"],
    ["2026-09-02", "overdue"],
  ] as const)(
    "on %s a requested payment reads as %s with its due date",
    (today, paymentStatus) => {
      expect(summarize(dueManual, date(today))).toMatchObject({
        paymentStatus,
        dueDate: date("2026-09-01"),
      });
    }
  );

  test("states no due date once nothing is requested", () => {
    const paid = makeTestManualInvoiceDocument("en-US", "450", {
      status: "paid",
      date: date("2026-08-20"),
    });
    const nothingDue = makeTestManualInvoiceDocument("en-US", "0", {
      status: "due",
      date: date("2026-08-01"),
    });

    expect(summarize(paid)).toMatchObject({
      paymentStatus: "paid",
      dueDate: null,
    });
    expect(summarize(nothingDue)).toMatchObject({
      paymentStatus: "issued",
      dueDate: null,
    });
  });

  test("dates the issue on the Prague calendar day", () => {
    const summary = getCustomerInvoiceSummary(
      {
        id: invoiceId,
        workspaceReservationId: null,
        issuedAt: Temporal.Instant.from("2026-08-31T22:30:00Z"),
        document: dueManual,
      },
      date("2026-09-01")
    );

    expect(summary.issuedOn).toBe(date("2026-09-01"));
  });
});

describe("customer invoice status label", () => {
  const statuses: readonly CustomerInvoiceStatus[] = [
    "paid",
    "issued",
    "due",
    "overdue",
    "cancelled",
  ];

  test.each(["en-US", "cs-CZ"] as const)(
    "names every status apart in %s",
    (locale) => {
      const labels = statuses.map((status) =>
        getCustomerInvoiceStatusLabel(status, locale)
      );

      expect(labels.every((label) => label.length > 0)).toBe(true);
      expect(new Set(labels).size).toBe(statuses.length);
    }
  );
});

describe("customer invoice CSV", () => {
  const partialCreditDocumentNumber =
    correctiveDocumentNumberSchema.make("WS-OD-2026-000002");
  const summaries: readonly CustomerInvoiceSummary[] = [
    summarize(dueManual, date("2026-09-02")),
    summarize(makeCoworkInvoiceDocument("en-US")),
    summarize(dueManual, date("2026-08-25"), {
      partialCredits: [
        {
          id: correctiveDocumentIdSchema.make(
            "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb91"
          ),
          documentNumber: partialCreditDocumentNumber,
          issuedAt: Temporal.Instant.from("2026-08-24T10:00:00Z"),
          creditedAmount: "150.50",
          currency: "CZK",
          cause: "partial_credit",
        },
      ],
    }),
    summarize(makeCoworkInvoiceDocument("en-US"), undefined, { cancellation }),
  ];
  const records = (locale: "en-US" | "cs-CZ") =>
    serializeCsv(getCustomerInvoiceCsvColumns(locale), summaries)
      .split("\r\n")
      .filter((record) => record.length > 0)
      .map((record) => record.split(","));

  test("writes a header and one record per invoice, keeping existing columns first and leaving credit columns empty on ordinary invoices", () => {
    const [header, ...rows] = records("en-US");

    assert(header !== undefined);
    expect(header).toEqual(
      getCustomerInvoiceCsvColumns("en-US").map((column) => column.header)
    );
    expect(header).toHaveLength(9);
    expect(header.every((cell) => cell.length > 0)).toBe(true);
    expect(rows).toEqual(
      summaries.map((summary) => {
        const hasCredit =
          summary.cancellation !== null || summary.partialCredits.length > 0;
        const correctiveNumbers = [
          ...summary.partialCredits.map((credit) => credit.documentNumber),
          ...(summary.cancellation
            ? [summary.cancellation.correctiveDocumentNumber]
            : []),
        ];
        return [
          summary.invoiceNumber,
          summary.issuedOn,
          summary.dueDate ?? "",
          summary.total.amount,
          summary.total.currency,
          getCustomerInvoiceStatusLabel(
            getCustomerInvoiceStatus(summary),
            "en-US"
          ),
          correctiveNumbers.join("; "),
          hasCredit ? summary.creditedTotal.amount : "",
          hasCredit ? summary.remainingTotal.amount : "",
        ];
      })
    );
    // Ordinary invoices leave Credited and Remaining empty.
    expect(rows[0]?.slice(7)).toEqual(["", ""]);
    expect(rows[1]?.slice(7)).toEqual(["", ""]);
    // Partially credited and cancelled invoices populate Credited and Remaining.
    expect(rows[2]?.slice(6)).toEqual([
      partialCreditDocumentNumber,
      "150.50",
      "300.00",
    ]);
    expect(rows[3]?.slice(6)).toEqual([
      correctiveDocumentNumber,
      summaries[3]?.total.amount,
      "0.00",
    ]);
  });

  test("localizes the header and statuses but not the data", () => {
    const english = records("en-US");
    const czech = records("cs-CZ");

    expect(czech[0]).not.toEqual(english[0]);
    const czechOverdue = czech[1];
    const czechPartiallyCredited = czech[3];
    const czechCancelled = czech[4];
    assert(
      czechOverdue !== undefined &&
        czechPartiallyCredited !== undefined &&
        czechCancelled !== undefined
    );
    expect(czechOverdue[5]).toBe(
      getCustomerInvoiceStatusLabel("overdue", "cs-CZ")
    );
    expect(czechPartiallyCredited.slice(5, 7)).toEqual([
      getCustomerInvoiceStatusLabel("issued", "cs-CZ"),
      partialCreditDocumentNumber,
    ]);
    expect(czechCancelled.slice(5, 7)).toEqual([
      getCustomerInvoiceStatusLabel("cancelled", "cs-CZ"),
      correctiveDocumentNumber,
    ]);
    const withoutStatus = (rows: string[][]) =>
      rows.slice(1).map((row) => row.toSpliced(5, 1));
    expect(withoutStatus(czech)).toEqual(withoutStatus(english));
  });

  test("combines recorded payments with partial credits and remaining-balance cancellations in summary and CSV", () => {
    const afterDue = date("2026-09-10");
    const creditOne = {
      id: correctiveDocumentIdSchema.make(
        "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb92"
      ),
      documentNumber: correctiveDocumentNumberSchema.make("WS-OD-2026-000011"),
      issuedAt: Temporal.Instant.from("2026-08-24T10:00:00Z"),
      creditedAmount: "150.50",
      currency: "CZK",
      cause: "partial_credit" as const,
    };
    const creditTwo = {
      id: correctiveDocumentIdSchema.make(
        "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb93"
      ),
      documentNumber: correctiveDocumentNumberSchema.make("WS-OD-2026-000012"),
      issuedAt: Temporal.Instant.from("2026-08-26T10:00:00Z"),
      creditedAmount: "100.00",
      currency: "CZK",
      cause: "partial_credit" as const,
    };
    const unpaidPartiallyCredited = summarize(dueManual, afterDue, {
      partialCredits: [creditOne],
    });
    const paidPartiallyCredited = summarize(dueManual, afterDue, {
      recordedPayment: { paidOn: date("2026-09-05") },
      partialCredits: [creditOne, creditTwo],
    });
    const paidThenCancelledAfterCredits = summarize(dueManual, afterDue, {
      recordedPayment: { paidOn: date("2026-09-05") },
      partialCredits: [creditOne, creditTwo],
      cancellation,
    });

    // Unpaid invoice with partial credit keeps its due date and overdue status until marked paid.
    expect(unpaidPartiallyCredited.paymentStatus).toBe("overdue");
    expect(getCustomerInvoiceStatus(unpaidPartiallyCredited)).toBe("overdue");
    expect(unpaidPartiallyCredited.dueDate).toBe(date("2026-09-01"));
    expect(unpaidPartiallyCredited.creditedTotal.amount).toBe("150.50");
    expect(unpaidPartiallyCredited.remainingTotal.amount).toBe("300.00");

    // Once marked paid, status is paid and dueDate clears while credited and remaining stay accurate.
    expect(paidPartiallyCredited.paymentStatus).toBe("paid");
    expect(getCustomerInvoiceStatus(paidPartiallyCredited)).toBe("paid");
    expect(paidPartiallyCredited.dueDate).toBeNull();
    expect(paidPartiallyCredited.creditedTotal.amount).toBe("250.50");
    expect(paidPartiallyCredited.remainingTotal.amount).toBe("200.00");

    // Cancelling the remaining balance after partial credits zeroes remainingTotal.
    expect(paidThenCancelledAfterCredits.paymentStatus).toBe("paid");
    expect(getCustomerInvoiceStatus(paidThenCancelledAfterCredits)).toBe(
      "cancelled"
    );
    expect(paidThenCancelledAfterCredits.dueDate).toBeNull();
    expect(paidThenCancelledAfterCredits.creditedTotal.amount).toBe("450.5");
    expect(paidThenCancelledAfterCredits.remainingTotal.amount).toBe("0.00");

    const csvRows = serializeCsv(getCustomerInvoiceCsvColumns("en-US"), [
      unpaidPartiallyCredited,
      paidPartiallyCredited,
      paidThenCancelledAfterCredits,
    ])
      .split("\r\n")
      .slice(1)
      .filter((row) => row.length > 0)
      .map((row) => row.split(","));
    expect(csvRows[0]?.[2]).toBe("2026-09-01");
    expect(csvRows[0]?.[5]).toBe("Overdue");
    expect(csvRows[0]?.slice(6)).toEqual([
      "WS-OD-2026-000011",
      "150.50",
      "300.00",
    ]);
    expect(csvRows[1]?.[2]).toBe("");
    expect(csvRows[1]?.[5]).toBe("Paid");
    expect(csvRows[1]?.slice(6)).toEqual([
      "WS-OD-2026-000011; WS-OD-2026-000012",
      "250.50",
      "200.00",
    ]);
    expect(csvRows[2]?.[2]).toBe("");
    expect(csvRows[2]?.[5]).toBe("Cancelled");
    expect(csvRows[2]?.slice(6)).toEqual([
      `WS-OD-2026-000011; WS-OD-2026-000012; ${correctiveDocumentNumber}`,
      "450.5",
      "0.00",
    ]);
  });
});

describe("invoiced reservation", () => {
  const instant = (value: string) => Temporal.Instant.from(value);
  const pragueMidnight = (day: string) =>
    Temporal.PlainDate.from(day)
      .toZonedDateTime({ timeZone: "Europe/Prague" })
      .toInstant();

  test("a cowork day spans that day's Prague midnights", () => {
    const document = makeCoworkInvoiceDocument("en-US");
    if (
      isLineItemInvoiceDocument(document) ||
      document.reservation.kind !== "cowork"
    )
      throw new Error("a cowork invoice");
    const day = Temporal.PlainDate.from(document.reservation.date);

    const reservation = getInvoicedReservation(document);

    expect(reservation?.product.kind).toBe("cowork");
    expect(reservation?.seats).toBeNull();
    expect(instant(reservation?.startsAt ?? "")).toEqual(
      pragueMidnight(day.toString())
    );
    expect(instant(reservation?.endsAt ?? "")).toEqual(
      pragueMidnight(day.add({ days: 1 }).toString())
    );
  });

  test("a meeting room keeps the instants it was booked for", () => {
    const document = makeMeetingRoomInvoiceDocument("en-US");
    if (
      isLineItemInvoiceDocument(document) ||
      document.reservation.kind !== "meeting-room"
    )
      throw new Error("a meeting-room invoice");

    const reservation = getInvoicedReservation(document);

    expect(reservation?.product).toEqual({ kind: "meeting-room" });
    expect(reservation?.seats).toBeNull();
    expect(instant(reservation?.startsAt ?? "")).toEqual(
      instant(document.reservation.startsAt)
    );
    expect(instant(reservation?.endsAt ?? "")).toEqual(
      instant(document.reservation.endsAt)
    );
  });

  test("an office spans its first day through the end of its last, with its seats", () => {
    const document = makeOfficeInvoiceDocument("en-US");
    if (
      isLineItemInvoiceDocument(document) ||
      document.reservation.kind !== "office"
    )
      throw new Error("an office invoice");
    const { startsOn, endsOn, seats } = document.reservation;

    const reservation = getInvoicedReservation(document);

    expect(reservation?.product).toEqual({ kind: "office" });
    expect(reservation?.seats).toBe(seats);
    expect(instant(reservation?.startsAt ?? "")).toEqual(
      pragueMidnight(startsOn)
    );
    expect(instant(reservation?.endsAt ?? "")).toEqual(
      pragueMidnight(
        Temporal.PlainDate.from(endsOn).add({ days: 1 }).toString()
      )
    );
  });

  test("a manual invoice invoices no reservation", () => {
    expect(getInvoicedReservation(dueManual)).toBeNull();
    expect(summarize(dueManual).reservation).toBeNull();
  });
});
