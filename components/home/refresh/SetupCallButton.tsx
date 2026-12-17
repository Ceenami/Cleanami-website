"use client";

import { trackAppointmentClick } from "@/lib/analytics";

// The same calendar the homepage's founder section has always opened.
const GOOGLE_CALENDAR_BOOKING_URL = "https://calendar.app.google/48bpmZiPgRz5CoA48";

export function SetupCallButton({ className }: { className: string }) {
  return (
    <a
      href={GOOGLE_CALENDAR_BOOKING_URL}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      onClick={() => trackAppointmentClick()}
    >
      Book a 5-minute setup call
    </a>
  );
}
