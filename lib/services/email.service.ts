import "server-only";
import { randomUUID } from "node:crypto";
import { enqueueAdminSmsSafely } from "./notifications/admin-sms.service";
import type { AdminSmsCategory } from "@/lib/notifications/admin-sms";
import {
  getResend,
  getEmailUnavailableMessage,
  EMAIL_FROM,
} from "@/lib/resend";
import CustomerPortalEmail from "../emails/CustomerPortalEmail";
import ResumeSetupEmail from "../emails/ResumeSetupEmail";
import TransactionalEmail, {
  type TransactionalEmailProps,
} from "../emails/TransactionalEmail";
import { SUPPORT_EMAIL } from "@/lib/constants/contact";
import {
  recordNotificationAttempt,
  type NotificationMeta,
} from "@/lib/services/notifications/notification-log";
import {
  entryAccessReminder,
  RESIDENTIAL_CANCELLATION_POLICY,
  getJobDisplay,
} from "@/lib/constants/service-type";
import type { ResidentialPurpose } from "@/lib/constants/residential-purpose";
import { cleanerNotificationUrl } from "@/lib/notifications/destination";
import { getAppBaseUrl } from "@/lib/app-url";

/**
 * `YYYY-MM-DD` is a calendar date, not an instant. Parsing it with `new Date()`
 * reads it as UTC midnight, which renders as the PREVIOUS day for every reader
 * east of Greenwich and for anyone whose runtime is not UTC — so a customer in
 * Florida is told their clean is a day earlier than it is. Split the fields and
 * build the label from them.
 */
function formatEasternDateLabel(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  if (!year || !month || !day) return isoDate;
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export type SendResult = { success: boolean; error?: string; providerMessageId?: string; status?: "sent" | "skipped" | "failed" | "unknown" };

/**
 * Generic branded transactional send. No-ops gracefully if Resend is unset.
 *
 * Every outcome is written to `notification_log`, including the no-op. An
 * unconfigured Resend key producing a `skipped` row is the whole point: without
 * it, "this notification was never triggered" and "it was triggered and there
 * were no credentials" look identical from the outside, and those are exactly
 * the two things that have to be told apart.
 *
 * `trigger` comes from the named wrapper below rather than from the ~30 places
 * that ask for an email — but an unnamed caller still produces a row.
 */
export async function sendTransactionalEmail(
  to: string,
  subject: string,
  props: TransactionalEmailProps,
  meta?: NotificationMeta,
): Promise<SendResult> {
  // Queue independently of email configuration, provider failure or acceptance.
  // Existing caller-level intents carry their stable business identity.
  if (meta?.adminSms) await enqueueAdminSmsSafely(meta.adminSms, meta.jobId ?? null);
  const logMeta: NotificationMeta = {
    trigger: "transactional_email",
    ...meta,
    recipient: to,
  };

  try {
    const resend = getResend();
    if (!resend) {
      const error = getEmailUnavailableMessage();
      await recordNotificationAttempt({
        channel: "email",
        status: "skipped",
        error,
        meta: logMeta,
      });
      return { success: false, error, status: "skipped" };
    }

    const { data, error } = await resend.emails.send({
      from: EMAIL_FROM,
      to,
      subject,
      react: TransactionalEmail(props),
    });
    if (error) {
      console.error("Resend error:", error);
      await recordNotificationAttempt({
        channel: "email",
        status: "failed",
        error: error.message,
        meta: logMeta,
      });
      return { success: false, error: error.message, status: "failed" };
    }
    await recordNotificationAttempt({
      channel: "email",
      status: "sent",
      providerMessageId: data?.id,
      meta: logMeta,
    });
    return { success: true, status: "sent", providerMessageId: data?.id };
  } catch (error) {
    console.error("Failed to send transactional email:", error);
    await recordNotificationAttempt({
      channel: "email",
      status: "failed",
      error,
      meta: logMeta,
    });
    return {
      success: false,
      status: "unknown",
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

const APP_URL = getAppBaseUrl();

export function sendBookingConfirmationEmail(params: {
  to: string;
  name?: string;
  propertyAddress: string;
  firstCleanDate?: string;
  subscriptionTerm?: { startDate: string; endDate: string };
  amount: string;
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    "Your CleanNami booking is confirmed",
    {
      previewText: "Your CleanNami booking is confirmed.",
      heading: "Booking confirmed 🎉",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `Your cleaning subscription for ${params.propertyAddress} is confirmed.`,
        ...(params.subscriptionTerm ? [
          `Your subscription term is ${params.subscriptionTerm.startDate} to ${params.subscriptionTerm.endDate} (US Eastern dates).`,
          "Your property credit is funded. This payment does not itself schedule a clean; the seven-day setup period applies.",
          `Amount paid for property credit: ${params.amount}.`,
        ] : [`Your first clean is scheduled for ${params.firstCleanDate}.`,
          `Amount charged for the first clean: ${params.amount}.`]),
      ],
      ctaLabel: "Open your portal",
      ctaUrl: `${APP_URL}/customer/dashboard`,
      footnote: "You can manage or cancel cleans anytime from your portal.",
    },
    { trigger: "booking_confirmation" },
  );
}

export function sendJobCompletionEmail(params: {
  to: string;
  name?: string;
  propertyAddress: string;
  serviceLabel?: string;
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    "Your clean is complete",
    {
      previewText: "Your CleanNami clean is complete.",
      heading: "Your clean is complete ✨",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `Your ${params.serviceLabel ?? "clean"} at ${params.propertyAddress} is complete.`,
        "Photo evidence and the completed checklist are available in your portal.",
      ],
      ctaLabel: "View details",
      ctaUrl: `${APP_URL}/customer/dashboard`,
    },
    { trigger: "job_completion" },
  );
}

/**
 * The residential booking confirmation. The client specified the fields:
 * customer name, address, service type, date and arrival window, price, pet
 * status and fee, entry/access reminder, payment status, support contact.
 *
 * The entry line comes from `entryAccessReminder()` — the method, never the
 * code. `entry_instructions` is a credential store and email is exactly the
 * surface it must never reach, so there is deliberately no parameter here that
 * could carry one.
 *
 * The cancellation sentence is not decoration: charging at booking creates an
 * obligation the hold model does not, so the customer has to be told the refund
 * path exists. Behind it is `cancelJobAsAdmin()` -> `voidCharge()`.
 */
export type ResidentialBookingConfirmation = {
  paymentWaived?: boolean;
  purchasedScope?: string[];
  cleaningLevel?: "standard" | "deep";
  purpose?: ResidentialPurpose;
  to: string;
  name?: string;
  propertyAddress: string;
  /** `YYYY-MM-DD`, as the customer chose it. */
  cleanDate: string;
  /** e.g. "9:00 AM - 11:00 AM". The window, not a single instant. */
  arrivalWindowLabel: string;
  amount: string;
  petsAllowed: boolean;
  petFeeApplied: boolean;
  entryMethod: string | null;
};

/**
 * The email's content, separated from sending it, so both the field list and
 * the no-door-code rule can actually be asserted. `sendTransactionalEmail`
 * returns `{ success, error }` and nothing about what it sent.
 */
export function buildResidentialBookingConfirmationEmail(
  params: ResidentialBookingConfirmation,
): { subject: string; props: TransactionalEmailProps } {
  const cleanDateLabel = formatEasternDateLabel(params.cleanDate);

  return {
    subject: "Your CleanNami house cleaning is booked",
    props: {
      previewText: "Your one-time house cleaning is confirmed.",
      heading: "Your clean is booked 🎉",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `Service: ${getJobDisplay({ serviceType: "residential_one_time", cleaningLevel: params.cleaningLevel, purpose: params.purpose }).label}.`,
        ...(params.purchasedScope ?? []),
        `Address: ${params.propertyAddress}.`,
        `Date: ${cleanDateLabel}. Arrival: ${params.arrivalWindowLabel}.`,
        params.paymentWaived ? "Payment was waived for this booking. No charge was taken."
          : `Paid today: ${params.amount}. Your payment is complete — there is nothing to pay on the day.`,
        params.petsAllowed
          ? params.petFeeApplied
            ? "Pets: yes. A $10 pet fee is included in the total above."
            : "Pets: yes."
          : "Pets: none reported.",
        entryAccessReminder(params.entryMethod),
        RESIDENTIAL_CANCELLATION_POLICY,
        `Questions? Reply to this email or contact us at ${SUPPORT_EMAIL}.`,
      ],
      ctaLabel: "Open your portal",
      ctaUrl: `${APP_URL}/customer/dashboard`,
    },
  };
}

export function sendResidentialBookingConfirmationEmail(
  params: ResidentialBookingConfirmation,
): Promise<SendResult> {
  const { subject, props } = buildResidentialBookingConfirmationEmail(params);
  return sendTransactionalEmail(params.to, subject, props, {
    trigger: "residential_booking_confirmation",
  });
}

/**
 * Admin alert by email, alongside the in-app row `notifyAdmins` always writes.
 *
 * The spec says email is "also used for admin alerts"; it never was. Reserved
 * for time-sensitive triggers — see `notifyAdmins`'s
 * `email` flag for why this is not the default.
 */
export function sendAdminAlertEmail(params: {
  jobId?: string;
  to: string;
  name?: string;
  subject: string;
  message: string;
  url?: string;
  smsIdentity?: string;
  smsCategory?: AdminSmsCategory;
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    `[CleanNami admin] ${params.subject}`,
    {
      previewText: params.subject,
      heading: params.subject,
      greeting: params.name ? `Hi ${params.name},` : "Hi,",
      bodyLines: [params.message],
      ctaLabel: params.url ? "Open in the dashboard" : undefined,
      ctaUrl: params.url ? `${APP_URL}${params.url}` : undefined,
    },
    { trigger: "admin_alert", jobId: params.jobId, adminSms: { identity: params.smsIdentity ?? `admin-alert:${randomUUID()}`, category: params.smsCategory ?? "admin_notice", destination: params.url } },
  );
}

export function sendCancellationEmail(params: {
  to: string;
  name?: string;
  propertyAddress: string;
  detail?: string;
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    "A clean was canceled",
    {
      previewText: "A CleanNami clean was canceled.",
      heading: "Clean canceled",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `A scheduled clean for ${params.propertyAddress} has been canceled.`,
        params.detail ?? "No charge applies for an on-time cancellation.",
      ],
      ctaLabel: "View your schedule",
      ctaUrl: `${APP_URL}/customer/dashboard`,
    },
    { trigger: "cancellation" },
  );
}

/**
 * 3B M2 (FR-A5.4, N-B4): one email per customer per sync listing every clean that
 * now needs their review. Nothing is canceled or charged until it is resolved.
 */
export function sendCalendarReviewEmail(params: {
  to: string;
  name?: string;
  items: { unit: string; when: string; reason: string }[];
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    "Calendar Discrepancy — Review Required",
    {
      previewText: "Some cleans no longer match your booking calendar.",
      heading: "Calendar Discrepancy — Review Required",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        "These cleans no longer match your booking calendar. They stay on the schedule and nothing is canceled or charged until you review them:",
        ...params.items.map((i) => `• ${i.unit} — ${i.when}: ${i.reason}`),
        "Open your properties page to keep each clean or ask us to remove it.",
      ],
      ctaLabel: "Review cleans",
      ctaUrl: `${APP_URL}/customer/properties`,
    },
    { trigger: "calendar_review" },
  );
}

/** 3B M3 FR-A9.5: notice before an accepted price cutover takes effect (>= 7 days). */
export function sendPriceChangeNoticeEmail(params: {
  to: string;
  name?: string;
  unit: string;
  effectiveFrom: string;
  oldPerClean: string;
  newPerClean: string;
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    "Your cleaning price is changing",
    {
      previewText: `Your per-clean price for ${params.unit} changes on ${params.effectiveFrom}.`,
      heading: "Your cleaning price is changing",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `As agreed, the per-clean price for ${params.unit} changes from ${params.oldPerClean} to ${params.newPerClean} for cleans on or after ${params.effectiveFrom}.`,
        "Cleans before that date, and any clean already billed, keep their current price.",
        "Questions? Reply to this email and we will help.",
      ],
      ctaLabel: "View your properties",
      ctaUrl: `${APP_URL}/customer/properties`,
    },
    { trigger: "price_change_notice" },
  );
}

export function sendPaymentFailedEmail(params: {
  to: string;
  name?: string;
  propertyAddress: string;
}): Promise<SendResult> {
  return sendTransactionalEmail(
    params.to,
    "Action needed: payment failed",
    {
      previewText: "A CleanNami payment failed.",
      heading: "We couldn't process your payment",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `A payment for your clean at ${params.propertyAddress} failed.`,
        "Please update your payment method to avoid interruption to your service.",
      ],
      ctaLabel: "Update payment",
      ctaUrl: `${APP_URL}/customer/dashboard`,
    },
    { trigger: "payment_failed" },
  );
}

export function sendCleanerAssignmentEmail(params: {
  to: string;
  name?: string;
  propertyAddress: string;
  jobDate: string;
  serviceLabel?: string;
  jobId?: string;
  url?: string;
}): Promise<SendResult> {
  const destination = cleanerNotificationUrl({
    type: "assignment", jobId: params.jobId,
    metadata: { url: params.url ?? (params.jobId ? `/cleaner/jobs/${params.jobId}` : "/cleaner/jobs") },
  }) ?? "/cleaner/jobs";
  return sendTransactionalEmail(
    params.to,
    "You've been assigned a new clean",
    {
      previewText: "New CleanNami job assignment.",
      heading: "New job assigned 🧽",
      greeting: params.name ? `Hi ${params.name},` : "Hi there,",
      bodyLines: [
        `You've been assigned a ${params.serviceLabel ?? "clean"} at ${params.propertyAddress}.`,
        `Scheduled for ${params.jobDate}.`,
      ],
      ctaLabel: "View job",
      ctaUrl: `${getAppBaseUrl()}${destination}`,
    },
    { trigger: "cleaner_assignment" },
  );
}

interface SendResumeEmailParams {
  to: string;
  resumeUrl: string;
  recipientName?: string;
}

/**
 * Sends the resume setup email after a call is booked.
 */
interface SendCustomerPortalEmailParams {
  to: string;
  loginUrl: string;
  recipientName?: string;
  isNewUser?: boolean;
}

export async function sendCustomerPortalEmail({
  to,
  loginUrl,
  recipientName,
  isNewUser,
}: SendCustomerPortalEmailParams): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const resend = getResend();
    if (!resend) {
      const unavailable = getEmailUnavailableMessage();
      await recordNotificationAttempt({
        channel: "email",
        status: "skipped",
        error: unavailable,
        meta: { trigger: "customer_portal_invite", recipient: to },
      });
      return { success: false, error: unavailable };
    }

    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to,
      subject: "Your CleanNami customer portal is ready",
      react: CustomerPortalEmail({ loginUrl, recipientName, isNewUser }),
    });

    if (error) {
      console.error("Resend error:", error);
      await recordNotificationAttempt({
        channel: "email",
        status: "failed",
        error: error.message,
        meta: { trigger: "customer_portal_invite", recipient: to },
      });
      return { success: false, error: error.message };
    }

    await recordNotificationAttempt({
      channel: "email",
      status: "sent",
      meta: { trigger: "customer_portal_invite", recipient: to },
    });
    return { success: true };
  } catch (error) {
    console.error("Failed to send customer portal email:", error);
    await recordNotificationAttempt({
      channel: "email",
      status: "failed",
      error,
      meta: { trigger: "customer_portal_invite", recipient: to },
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

export async function sendResumeEmail({
  to,
  resumeUrl,
  recipientName,
}: SendResumeEmailParams): Promise<{ success: boolean; error?: string }> {
  try {
    const resend = getResend();
    if (!resend) {
      const unavailable = getEmailUnavailableMessage();
      await recordNotificationAttempt({
        channel: "email",
        status: "skipped",
        error: unavailable,
        meta: { trigger: "resume_setup", recipient: to },
      });
      return { success: false, error: unavailable };
    }

    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to,
      subject: "Your CleanNami setup call + resume link",
      react: ResumeSetupEmail({ resumeUrl, recipientName }),
    });

    if (error) {
      console.error("Resend error:", error);
      await recordNotificationAttempt({
        channel: "email",
        status: "failed",
        error: error.message,
        meta: { trigger: "resume_setup", recipient: to },
      });
      return { success: false, error: error.message };
    }

    await recordNotificationAttempt({
      channel: "email",
      status: "sent",
      meta: { trigger: "resume_setup", recipient: to },
    });
    return { success: true };
  } catch (error) {
    console.error("Failed to send resume email:", error);
    await recordNotificationAttempt({
      channel: "email",
      status: "failed",
      error,
      meta: { trigger: "resume_setup", recipient: to },
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}
