import { Suspense } from "react";
import { SignupModal } from "@/components/customers/cta-booking-button";
import type { ServiceType } from "@/lib/constants/service-type";

/** The booking modal's own button, styled and labelled for the homepage. */
export function BookButton({
  label,
  className,
  service,
}: {
  label: string;
  className: string;
  service?: ServiceType;
}) {
  return (
    <Suspense fallback={<button type="button" className={className}>{label}</button>}>
      <SignupModal initialService={service} triggerLabel={label} triggerClassName={className} />
    </Suspense>
  );
}
