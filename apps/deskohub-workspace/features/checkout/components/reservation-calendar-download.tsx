"use client";

import type { BookingCalendarEvent } from "@deskohub/reservation";
import { bookingCalendarFile } from "@deskohub/reservation";
import { Button } from "@/shared/components/ui/button";

/**
 * Download the booking the authorized status page already displays. The
 * calendar file contains only that reservation's times and display title.
 */
export function ReservationCalendarDownload({
  event,
  label,
}: {
  readonly event: BookingCalendarEvent;
  readonly label: string;
}) {
  const download = () => {
    const file = new Blob(
      [bookingCalendarFile(event, new Date().toISOString())],
      {
        type: "text/calendar;charset=utf-8",
      }
    );
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = `reservation-${event.uid}.ics`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <Button
      className="mt-4"
      fullWidth
      onClick={download}
      size="lg"
      type="button"
      variant="secondary"
    >
      {label}
    </Button>
  );
}
