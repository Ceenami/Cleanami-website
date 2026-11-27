import "server-only";

import twilio from "twilio";
import { db } from "@/db";
import { cleaners } from "@/db/schemas";
import { eq, sql } from "drizzle-orm";
import { normalizeSmsPhone } from "@/lib/sms/consent";
import { getCleanerSmsConsentState } from "@/lib/services/cleaner-sms-consent";

import {
  recordNotificationAttempt,
  type NotificationMeta,
} from "@/lib/services/notifications/notification-log";

type TwilioClient = ReturnType<typeof twilio>;

let cached: TwilioClient | null | undefined;

/** Lazily build a Twilio client; returns null if env is unconfigured (no-op). */
export function getTwilio(): TwilioClient | null {
  if (cached !== undefined) return cached;

  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) {
    cached = null;
    return null;
  }
  cached = twilio(sid, token);
  return cached;
}

/**
 * Send a time-critical SMS. Silently no-ops (returns false) when Twilio or the
 * from-number is not configured, or the recipient has no phone — matching the
 * app's graceful-degradation pattern for optional providers.
 */
export const SMS_OPT_OUT_FOOTER = "Reply STOP to opt out or HELP for help.";

/**
 * Opt-out instructions go on the first text a number receives in each
 * calendar month (Eastern), and on the first text after that number last
 * opted in (consent or carrier START). Derived from what was actually sent,
 * so no separate flag can drift. Carrier STOP/HELP handling never depends on
 * the footer being present.
 */
export async function optOutFooterDue(channel: "cleaner" | "admin", phone: string): Promise<boolean> {
  try {
    return await footerLookup(channel, phone);
  } catch (error) {
    // Never block a time-critical text on this lookup; include the footer instead.
    console.error("[sms.service] opt-out footer lookup failed; including footer", error);
    return true;
  }
}

async function footerLookup(channel: "cleaner" | "admin", phone: string): Promise<boolean> {
  const monthStart = sql`(date_trunc('month', now() at time zone 'America/New_York') at time zone 'America/New_York')`;
  const result = channel === "cleaner"
    ? await db.execute(sql`select 1 from notification_log n
        where n.channel = 'sms' and n.status = 'sent'
          and n.created_at >= greatest(${monthStart}, coalesce((select max(e.created_at) from cleaner_sms_consent_events e
            where e.phone = ${phone} and e.event_type in ('consent_granted', 'consent_imported', 'carrier_start')), '-infinity'::timestamptz))
          and regexp_replace(coalesce(n.recipient, ''), '[^0-9]', '', 'g') in (${phone.replace(/\D/g, "")}, ${localDigits(phone)})
        limit 1`)
    : await db.execute(sql`select 1 from admin_sms_intents i
        where i.recipient = ${phone} and i.state = 'sent'
          -- Dispatch time, not created_at: an intent is created at its transaction's start,
          -- which precedes the opted_in_at written earlier in that same transaction.
          and coalesce(i.claimed_at, i.created_at) >= greatest(${monthStart}, coalesce((select max(greatest(p.last_start_at, p.opted_in_at)) from admin_sms_preferences p
            where p.recipient = ${phone}), '-infinity'::timestamptz))
        limit 1`);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as unknown[];
  return rows.length === 0;
}

/** Stored cleaner phones may lack the +1 country code. */
function localDigits(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

export function smsRecipientBlock(to: string): { reason: string; error: string } | null {
  const environment = process.env.SMS_ENVIRONMENT?.trim();
  if (environment === "production") return null;
  if (environment !== "test") {
    return { reason: "environment_unset", error: "SMS_ENVIRONMENT is not set to production or test" };
  }
  const allowed = (process.env.SMS_TEST_RECIPIENTS ?? "").split(",").map(normalizeSmsPhone).filter(Boolean);
  const recipient = normalizeSmsPhone(to);
  if (!recipient || !allowed.includes(recipient)) {
    return { reason: "test_recipient", error: "Recipient is not on the SMS test allowlist" };
  }
  return null;
}

export type SmsOutcome ={ status: "sent" | "skipped" | "failed" | "unknown"; reason?: string; providerMessageId?: string };

export async function sendSmsOutcome(
  to: string | null | undefined,
  body: string,
  meta: NotificationMeta & { cleanerId: string }
): Promise<SmsOutcome> {
  const client = getTwilio();
  const from = process.env.TWILIO_FROM_NUMBER;
  const messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID;
  const logMeta: NotificationMeta = {
    trigger: "sms",
    ...meta,
    recipient: to ?? null,
  };

  // Three different reasons for the same silence, and the log tells them
  // apart: no Twilio credentials, no from-number, or a cleaner with no phone
  // on file. The third is an operational problem and the first two are not.
  if (!client || (!from && !messagingServiceSid) || !to) {
    await recordNotificationAttempt({
      channel: "sms",
      status: "skipped",
      error: !client
        ? "Twilio is not configured"
        : !from && !messagingServiceSid
          ? "No Twilio sender is configured"
          : "no phone number on file for this recipient",
      meta: logMeta,
    });
    return { status: "skipped", reason: !client ? "unconfigured" : !to ? "missing_phone" : "missing_sender" };
  }

  // Fail closed: a deployment must declare SMS_ENVIRONMENT. In "test", only
  // allowlisted numbers can receive texts, so a test backend can never reach
  // a real cleaner even if its data holds real, consented phone numbers.
  const recipientBlock = smsRecipientBlock(to);
  if (recipientBlock) {
    await recordNotificationAttempt({ channel: "sms", status: "skipped", error: recipientBlock.error, meta: logMeta });
    return { status: "skipped", reason: recipientBlock.reason };
  }

  try {
    const normalized = normalizeSmsPhone(to);
    const [cleaner] = await db.select({ phone: cleaners.phone, accountStatus: cleaners.accountStatus }).from(cleaners)
      .where(eq(cleaners.id, meta.cleanerId)).limit(1);
    if (!cleaner || cleaner.accountStatus !== "active") {
      await recordNotificationAttempt({ channel: "sms", status: "skipped", error: "Cleaner is not active", meta: logMeta });
      return { status: "skipped", reason: "inactive" };
    }
    const consent = await getCleanerSmsConsentState(meta.cleanerId, cleaner?.phone ?? null);
    if (!normalized || normalized !== consent.phone || !consent.canSend) {
      await recordNotificationAttempt({
        channel: "sms", status: "skipped",
        error: "No current SMS consent for this number, or carrier opt-out is active",
        meta: logMeta,
      });
      return { status: "skipped", reason: "consent" };
    }
    const footer = await optOutFooterDue("cleaner", normalized);
    const sent = await client.messages.create({
      to: normalized,
      ...(messagingServiceSid ? { messagingServiceSid } : { from }),
      body: `CleanNami: ${body}${footer ? `\n${SMS_OPT_OUT_FOOTER}` : ""}`,
      ...(process.env.NOTIFICATION_WORKFLOWS_SCHEMA_READY === "true" && process.env.TWILIO_STATUS_WEBHOOK_URL
        ? { statusCallback: process.env.TWILIO_STATUS_WEBHOOK_URL } : {}),
    });
    await recordNotificationAttempt({
      channel: "sms",
      status: "sent",
      providerMessageId: sent.sid,
      meta: logMeta,
    });
    return { status: "sent", providerMessageId: sent.sid };
  } catch (error) {
    console.error("[sms.service] send failed:", error);
    await recordNotificationAttempt({
      channel: "sms",
      status: "failed",
      error,
      meta: logMeta,
    });
    // Transport errors can occur after provider acceptance. Do not automatically replay.
    const code = typeof error === "object" && error && "status" in error ? Number(error.status) : 0;
    return { status: code >= 400 && code < 500 ? "failed" : "unknown", reason: "provider" };
  }
}

/** Boolean compatibility for existing callers; new dispatchers retain the full outcome. */
export async function sendSms(to: string | null | undefined, body: string, meta: NotificationMeta & { cleanerId: string }): Promise<boolean> {
  return (await sendSmsOutcome(to, body, meta)).status === "sent";
}
