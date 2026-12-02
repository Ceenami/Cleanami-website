import "server-only";
import { activateOnPaidBooking } from "@/lib/services/portfolio/accounts.service";
import { recordRentalFunding } from "./payment/rental-credit";

import { getDbOrNull } from "@/db";
import { createAdminClient } from "@/lib/supabase/server";
import {
  customers,
  properties,
  subscriptions,
  checklistFiles,
  jobs,
} from "@/db/schema";
import { SignupFormData, signupFormSchema, paidSignupFormSchema, prepaidSignupFormSchema } from "@/lib/validations/bookng-modal";
import { ICalService } from "@/lib/services/iCal/ical.service";
import { eq } from "drizzle-orm";
import { getStripe } from "@/lib/stripe/get-stripe";
import { geocodeAddressResult } from "@/lib/services/google-maps/geocoding";
import { SERVICE_UNAVAILABLE } from "@/lib/env/messages";
import { inviteCustomerToPortalAfterPayment } from "@/lib/services/auth/customer-account.service";
import { sendBookingConfirmationEmail } from "@/lib/services/email.service";
import { PricingService } from "@/lib/services/pricing.service";
import { normalizeSignupFormDataForPricing } from "@/lib/validations/bookng-modal/serialize-signup-form";
import {
  CHECKLIST_ALLOWED_MIME_TYPES,
  CHECKLIST_MAX_FILE_SIZE_BYTES,
} from "@/lib/constants/checklist-files";
import { applyFirstCleanDiscount } from "@/lib/pricing/first-clean-discount";
import { recordPromoRedemptionByCode } from "@/lib/services/promo-code.service";
import { recordSubscriptionMinimum } from "./subscription-minimum.service";
import { recordSubscriptionTerm } from "./subscription-term.service";
import { THIRTY_DAY_MINIMUM, thirtyDayMinimumEndDate } from "@/lib/subscriptions/minimum";
import { verifySettledPayment } from "./payment/verify-settled-payment";
import { loadPaidRentalCheckout } from "./rental-checkout.service";
import { PURCHASE_DATE_START, purchaseTermDates } from "@/lib/subscriptions/purchase-start";

const pricingService = new PricingService();

export type CompleteOnboardingResult =
  | {
      success: true;
      data: {
        customer: { id: string };
        property: { id: string };
        subscription: { id: string };
        fileUploadResults: Array<{
          fileName: string;
          success: boolean;
          error?: string;
        }>;
        portalInviteEmailSent: boolean;
        alreadyCompleted?: boolean;
      };
    }
  | { success: false; error: string };

/**
 * Coordinates as the property columns want them (numeric -> string).
 *
 * This used to be a private reimplementation of the Google call, which meant it
 * could not tell "address does not exist" from "we could not reach Google" and
 * drifted from the shared geocoder. It now delegates, keeping only the
 * string-coercion and the null-on-any-failure contract — onboarding runs AFTER
 * the card is charged, so it must never fail on a geocode problem.
 */
async function geocodeAddress(
  address: string
): Promise<{ latitude: string; longitude: string } | null> {
  const result = await geocodeAddressResult(address);
  if (result.status !== "ok") {
    console.warn(
      `[completeOnboarding] geocode unusable (${result.status}) for: ${address}`
    );
    return null;
  }
  return {
    latitude: result.coordinates.latitude.toString(),
    longitude: result.coordinates.longitude.toString(),
  };
}

async function uploadFileWithRetry(
  supabase: Awaited<ReturnType<typeof createAdminClient>>,
  storagePath: string,
  file: File,
  maxRetries = 3
): Promise<{ success: boolean; error?: { message?: string } }> {
  for (let i = 0; i < maxRetries; i++) {
    const { error } = await supabase.storage
      .from("checklists")
      .upload(storagePath, file);

    if (!error) return { success: true };

    if (i === maxRetries - 1) return { success: false, error };

    await new Promise((resolve) => setTimeout(resolve, 1000 * (i + 1)));
  }

  return { success: false, error: { message: "Max retries exceeded" } };
}

export async function completeOnboardingForPayment(
  formData: SignupFormData,
  paymentIntentId: string,
  /**
   * 3B M1 (FR-A2.9): activate a unit the admin already prepared instead of
   * creating a property. Every payment check below is unchanged; only the
   * property step differs: the existing unit is locked, must belong to the paying
   * customer, be `ready` and match the paid address, and becomes `active`.
   */
  options: { existingPropertyId?: string } = {},
): Promise<CompleteOnboardingResult> {
  try {
    const stripe = getStripe();
    if (!stripe) {
      return { success: false, error: SERVICE_UNAVAILABLE.stripe };
    }

    const db = getDbOrNull();
    if (!db) {
      return { success: false, error: SERVICE_UNAVAILABLE.database };
    }

    const existingSubscription = await db.query.subscriptions.findFirst({
      where: eq(subscriptions.firstCleanPaymentId, paymentIntentId),
    });

    if (existingSubscription) {
      const existingCustomer = await db.query.customers.findFirst({
        where: eq(customers.id, existingSubscription.customerId),
      });

      if (!existingCustomer) {
        return {
          success: false,
          error: "Subscription record exists but customer could not be found.",
        };
      }

      const accountResult = await inviteCustomerToPortalAfterPayment({
        email: existingCustomer.email,
        name: existingCustomer.name,
      });

      return {
        success: true,
        data: {
          customer: { id: existingSubscription.customerId },
          property: { id: existingSubscription.propertyId },
          subscription: { id: existingSubscription.id },
          fileUploadResults: [],
          portalInviteEmailSent: accountResult.success
            ? accountResult.emailSent
            : false,
          alreadyCompleted: true,
        },
      };
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    const checkout = await loadPaidRentalCheckout(paymentIntent, formData);
    const purchaseDateStart = checkout?.terms.subscriptionStartPolicy === PURCHASE_DATE_START;
    if (checkout?.terms.subscriptionStartPolicy && !purchaseDateStart)
      throw Error("Unsupported accepted subscription start policy; preserve payment for review");
    const validatedData = (purchaseDateStart ? prepaidSignupFormSchema : checkout ? paidSignupFormSchema : signupFormSchema).parse(checkout ? {
      ...formData, ...checkout.terms.form,
      firstCleanDate: checkout.terms.form.firstCleanDate ? new Date(checkout.terms.form.firstCleanDate as string) : undefined,
    } : formData);
    const stripeCustomerId =
      typeof paymentIntent.customer === "string" ? paymentIntent.customer : null;

    if (paymentIntent.status !== "succeeded") {
      return {
        success: false,
        error:
          "Payment has not completed successfully. Customer portal access cannot be granted.",
      };
    }
    let purchaseDates: ReturnType<typeof purchaseTermDates> | undefined;
    let fundingPayment = paymentIntent;
    if (purchaseDateStart) {
      const charge = typeof paymentIntent.latest_charge === "string"
        ? await stripe.charges.retrieve(paymentIntent.latest_charge) : paymentIntent.latest_charge;
      if (!charge || charge.payment_intent !== paymentIntent.id || !charge.paid || !charge.captured)
        throw Error("Verified successful purchase time is required; preserve payment for review");
      purchaseDates = purchaseTermDates(charge.created, Number(checkout!.terms.form.subscriptionMonths));
      fundingPayment = { ...paymentIntent, latest_charge: charge };
    }

    if (!stripeCustomerId) {
      return {
        success: false,
        error:
          "Critical: Could not find a Stripe Customer ID associated with this payment.",
      };
    }

    // Verify the PaymentIntent actually belongs to THIS booking and was charged
    // the correct amount — not merely that some PI "succeeded" (2.5 / PAY-6).
    // Without this, a third party's succeeded PI id could be replayed to mint a
    // subscription bound to attacker-chosen form data.
    if (paymentIntent.currency !== "usd") {
      return {
        success: false,
        error: "Payment currency mismatch. Please contact support.",
      };
    }

    const piEmail =
      typeof paymentIntent.metadata?.customer_email === "string"
        ? paymentIntent.metadata.customer_email
        : null;
    if (
      !piEmail ||
      piEmail.toLowerCase() !== validatedData.email.toLowerCase()
    ) {
      return {
        success: false,
        error:
          "This payment does not match the submitted booking. Please contact support.",
      };
    }

    // The address is service-area checked when the PaymentIntent is created,
    // and the intent's metadata is written with the secret key — so comparing
    // against it closes the swap: pay for an in-area address, then complete
    // with an out-of-area one. Same failure shape as the email check above.
    const piAddress =
      typeof paymentIntent.metadata?.property_address === "string"
        ? paymentIntent.metadata.property_address
        : null;
    if (
      !piAddress ||
      piAddress.trim().toLowerCase() !==
        (validatedData.address ?? "").trim().toLowerCase()
    ) {
      return {
        success: false,
        error:
          "This payment does not match the submitted property address. Please contact support.",
      };
    }

    // A succeeded intent can already be partially/fully refunded or awaiting
    // a refund. Do not turn that payment into a new prepaid subscription.
    try {
      await verifySettledPayment(stripe, paymentIntent);
    } catch {
      return {
        success: false,
        error: "This payment needs review or has entered refund processing. Contact CleanNami before paying again.",
      };
    }

    const expectedPrice = checkout?.terms.price ?? await pricingService.calculatePrice(
      normalizeSignupFormDataForPricing(validatedData)
    );
    const expectedAmountInCents = Math.round(expectedPrice.totalPerClean * 100);

    // The charge is the calculated price minus the two first-clean-only
    // discounts, both of which were resolved server-side when the intent was
    // created and stamped on its metadata (create-payment-intent.service.ts).
    // Re-deriving them from the metadata rather than from live config is
    // deliberate: an admin changing the first-clean discount, or a promo code
    // expiring, between checkout and completion must not invalidate a booking
    // the customer has already paid for. Metadata is written with the secret
    // key, so it is ours, not the client's. Intents created before these keys
    // existed read as zero and behave exactly as they did before.
    const metadataCents = (key: string): number => {
      const raw = paymentIntent.metadata?.[key];
      const parsed = raw === undefined ? 0 : Number(raw);
      return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
    };

    const firstCleanDiscountPercent = Math.min(
      100,
      metadataCents("first_clean_discount_percent")
    );
    const expectedAfterFirstClean = applyFirstCleanDiscount(
      expectedAmountInCents,
      firstCleanDiscountPercent
    );
    const promoDiscountCents = Math.min(
      metadataCents("promo_discount_cents"),
      expectedAfterFirstClean
    );
    const expectedChargeCents = checkout?.providerParams.amount ?? (expectedAfterFirstClean - promoDiscountCents);

    if (paymentIntent.amount !== expectedChargeCents) {
      return {
        success: false,
        error:
          "The payment amount does not match the expected price for this booking. Please contact support.",
      };
    }

    const {
      name,
      email,
      phoneNumber,
      address,
      sqft,
      bedrooms,
      bathrooms,
      hasHotTub,
      laundryService,
      laundryLoads,
      hotTubService,
      hotTubDrain,
      hotTubDrainCadence,
      subscriptionMonths,
      checklistFile,
      useDefaultChecklist,
      checklistSheetUrl,
      iCalUrl,
      firstCleanDate,
    } = validatedData;

    if (checklistFile && checklistFile.length > 0) {
      for (const file of checklistFile) {
        if (file.size > CHECKLIST_MAX_FILE_SIZE_BYTES) {
          return {
            success: false,
            error: `File ${file.name} is too large. Maximum size is 10MB.`,
          };
        }
        if (!CHECKLIST_ALLOWED_MIME_TYPES.includes(file.type)) {
          return {
            success: false,
            error: `File ${file.name} has an unsupported format. Please use PDF, Word, Excel, JPG or PNG files.`,
          };
        }
      }
    }

    const coordinates = await geocodeAddress(address);

    const result = await db.transaction(async (tx) => {
      const [customer] = await tx
        .insert(customers)
        .values({
          name,
          email,
          phone: phoneNumber,
          stripeCustomerId,
          portalAccessEnabled: true,
        })
        .onConflictDoUpdate({
          target: customers.email,
          set: {
            name,
            phone: phoneNumber,
            stripeCustomerId,
            portalAccessEnabled: true,
            updatedAt: new Date(),
            // 3B M1 (FR-A2.3): a draft/invited account becomes active on its first paid booking.
            ...activateOnPaidBooking,
          },
        })
        .returning();

      const propertyValues: Record<string, unknown> = {
        customerId: customer.id,
        address,
        sqFt: sqft,
        bedCount: bedrooms,
        bathCount: String(bathrooms),
        hasHotTub,
        laundryType: laundryService,
        laundryLoads,
        hotTubServiceLevel: hotTubService,
        hotTubDrain,
        hotTubDrainCadence,
        useDefaultChecklist,
        iCalUrl,
        defaultCheckInTime: validatedData.defaultCheckInTime,
        defaultCheckOutTime: validatedData.defaultCheckOutTime,
        /**
         * Counterproposal items 5, 6, 7 (M3). `petsAllowed` is a pricing input
         * and the intent was created with it, so failing to persist it would
         * make every later re-price of this property disagree with what the
         * customer was charged.
         *
         * `entryInstructions` holds door codes. This row is the ONLY place it
         * lives. It is not in the intent metadata above, and it
         * must not reach an email, a notification, `jobs.notes` or
         * `jobs.addons_snapshot`.
         */
        petsAllowed: validatedData.petsAllowed ?? false,
        entryMethod: validatedData.entryMethod ?? null,
        entryInstructions: validatedData.entryInstructions ?? null,
        parkingInstructions: validatedData.parkingInstructions ?? null,
        /**
         * Hard-coded, never read from the form. This is the vacation-rental
         * completion path; a form field that could re-label the property is a
         * field an attacker can flip. Every insert path
         * passes it explicitly".
         */
        serviceType: "vacation_rental_subscription",
      };

      if (coordinates) {
        propertyValues.latitude = coordinates.latitude;
        propertyValues.longitude = coordinates.longitude;
        propertyValues.geocodedAt = new Date();
      }

      let property: typeof properties.$inferSelect;
      if (options.existingPropertyId) {
        const [unit] = await tx.select().from(properties)
          .where(eq(properties.id, options.existingPropertyId)).for("update");
        if (!unit || unit.customerId !== customer.id)
          throw Error("Activated unit does not belong to the paying account; preserve payment for review");
        if (unit.setupStatus !== "ready" && unit.setupStatus !== "active")
          throw Error("Unit is no longer ready for activation; preserve payment for review");
        if (unit.address.trim().toLowerCase() !== address.trim().toLowerCase())
          throw Error("Activated unit address does not match the paid booking; preserve payment for review");
        [property] = await tx.update(properties)
          .set({ setupStatus: "active", updatedAt: new Date() })
          .where(eq(properties.id, unit.id)).returning();
      } else {
        [property] = await tx
          .insert(properties)
          .values(propertyValues as typeof properties.$inferInsert)
          .returning();
      }

      const startDate = purchaseDates ? new Date(`${purchaseDates.startDate}T12:00:00Z`) : new Date(firstCleanDate!);
      const endDate = new Date(startDate);
      endDate.setMonth(endDate.getMonth() + subscriptionMonths);
      const issuedStartDay = purchaseDates?.startDate ?? firstCleanDate!.toISOString().split("T")[0];
      let issuedEndDay = purchaseDates?.endDate ?? endDate.toISOString().split("T")[0];
      if (paymentIntent.metadata?.subscription_minimum_policy === THIRTY_DAY_MINIMUM) {
        // A short February term must not end before its disclosed minimum.
        const minimumEndDay = thirtyDayMinimumEndDate(issuedStartDay);
        if (issuedEndDay < minimumEndDay) issuedEndDay = minimumEndDay;
      }

      const [subscription] = await tx
        .insert(subscriptions)
        .values({
          customerId: customer.id,
          propertyId: property.id,
          stripeSubscriptionId: null,
          durationMonths: subscriptionMonths,
          firstCleanPaymentId: paymentIntentId,
          isFirstCleanPrepaid: true,
          status: "active",
          startDate: issuedStartDay,
          endDate: issuedEndDay,
        })
        .returning();

      await recordSubscriptionMinimum(tx, subscription, paymentIntent.metadata?.subscription_minimum_policy);
      await recordSubscriptionTerm(tx, subscription, paymentIntent.metadata?.subscription_term_end_policy);
      await recordRentalFunding(tx, subscription, fundingPayment, checkout?.terms);
      return { customer, property, subscription };
    });

    // Burn the promo code now that the booking is real. Deliberately after the
    // subscription exists rather than at checkout, so an abandoned payment form
    // never consumes a redemption. Idempotent on the PaymentIntent id, and
    // best-effort: the customer has already been charged the discounted amount,
    // so a bookkeeping failure must not fail the onboarding.
    const redeemedPromoCode = paymentIntent.metadata?.promo_code;
    if (redeemedPromoCode) {
      await recordPromoRedemptionByCode({
        code: redeemedPromoCode,
        customerEmail: email,
        customerId: result.customer.id,
        subscriptionId: result.subscription.id,
        paymentIntentId,
        originalAmountCents: expectedAmountInCents,
        discountAmountCents: promoDiscountCents,
        finalAmountCents: paymentIntent.amount,
      });
    }

    const fileUploadResults: Array<{
      fileName: string;
      success: boolean;
      error?: string;
    }> = [];

    if (checklistFile && checklistFile.length > 0) {
      const supabase = await createAdminClient();

      for (const file of checklistFile) {
        try {
          const storagePath = `checklists/${result.property.id}/${file.name}`;
          const uploadResult = await uploadFileWithRetry(
            supabase,
            storagePath,
            file
          );

          if (uploadResult.success) {
            await db.insert(checklistFiles).values({
              propertyId: result.property.id,
              fileName: file.name,
              storagePath,
              fileSize: file.size,
            });
            fileUploadResults.push({ fileName: file.name, success: true });
          } else {
            fileUploadResults.push({
              fileName: file.name,
              success: false,
              error: uploadResult.error?.message || "Unknown upload error",
            });
          }
        } catch (fileError) {
          fileUploadResults.push({
            fileName: file.name,
            success: false,
            error:
              fileError instanceof Error ? fileError.message : "Unknown error",
          });
        }
      }
    }

    if (checklistSheetUrl) {
      try {
        const parsed = new URL(checklistSheetUrl);
        await db.insert(checklistFiles).values({
          propertyId: result.property.id,
          fileName: `Checklist link (${parsed.hostname})`,
          sourceUrl: parsed.toString(),
        });
        fileUploadResults.push({ fileName: checklistSheetUrl, success: true });
      } catch (linkError) {
        // Already validated as a URL by the schema — best-effort, never fail
        // an already-charged booking over the checklist link.
        console.error("[complete-onboarding] checklist link save failed", linkError);
        fileUploadResults.push({
          fileName: checklistSheetUrl,
          success: false,
          error:
            linkError instanceof Error ? linkError.message : "Unknown error",
        });
      }
    }

    if (result.subscription && iCalUrl) {
      try {
        const icalService = new ICalService(db);
        await icalService.syncCalendar({
          subscriptionId: result.subscription.id,
        });

        const firstJob = await db.query.jobs.findFirst({
          where: eq(jobs.subscriptionId, result.subscription.id),
          orderBy: (jobsTable, { asc }) => [
            asc(jobsTable.checkOutTime),
            asc(jobsTable.createdAt),
          ],
        });

        if (firstJob && !paymentIntent.metadata?.rental_finance_policy) {
          await db
            .update(jobs)
            .set({
              paymentIntentId,
              paymentStatus: "captured",
            })
            .where(eq(jobs.id, firstJob.id));
        }
      } catch (syncError) {
        console.error(
          `Initial calendar sync failed for subscription ${result.subscription.id}`,
          syncError
        );
      }
    }

    const accountResult = await inviteCustomerToPortalAfterPayment({
      email,
      name,
    });

    if (!accountResult.success) {
      return { success: false, error: accountResult.error };
    }

    // Booking confirmation email (best-effort; never blocks onboarding).
    try {
      await sendBookingConfirmationEmail({
        to: email,
        name,
        propertyAddress: result.property.address,
        ...(purchaseDates ? { subscriptionTerm: { startDate: purchaseDates.startDate, endDate: result.subscription.endDate } }
          : { firstCleanDate: firstCleanDate!.toDateString() }),
        amount: `$${(paymentIntent.amount / 100).toFixed(2)}`,
      });
    } catch (emailError) {
      console.error("[complete-onboarding] confirmation email failed:", emailError);
    }

    return {
      success: true,
      data: {
        customer: { id: result.customer.id },
        property: { id: result.property.id },
        subscription: { id: result.subscription.id },
        fileUploadResults,
        portalInviteEmailSent: accountResult.emailSent,
      },
    };
  } catch (error) {
    console.error("CRITICAL: Onboarding failed after successful payment.", {
      paymentIntentId,
      error: error instanceof Error ? error.message : String(error),
    });

    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to save subscription details. Please contact support.",
    };
  }
}
