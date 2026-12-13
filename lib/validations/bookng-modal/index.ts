import { z } from "zod";
import {
  LAUNDRY_LOADS_REQUIRED_MESSAGE,
  laundryLoadsMissing,
} from "@/lib/validations/laundry-loads";
import { ENTRY_METHOD_VALUES, SERVICE_TYPES } from "@/lib/constants/service-type";
import { EMAILS_DONT_MATCH, emailsMatch } from "@/lib/validations/email-confirm";

function createSignupFormSchema(enforceNotice: boolean, requireChecklist = true, allowNoCleanDate = false) {
  return z
  .object({
    name: z.string().min(2, "Name is required"),
    email: z.email(),
    emailConfirm: z.email(),
    phoneNumber: z.string().min(10, "A valid phone number is required"),
    address: z.string().min(5, "Address is required"),
    isAddressInServiceArea: z.boolean().refine((val) => val === true, {
      message: "The selected address must be within our service area.",
    }),
    sqft: z.number().positive(),
    bedrooms: z.number().int("Please enter a whole number of bedrooms").min(1, "Must have at least 1 bedroom"),
    // Only full bathrooms are priced; half baths aren't a supported concept.
    bathrooms: z.number().int("Please enter a whole number of bathrooms").min(1, "Must have at least 1 bathroom"),
    checklistFile: z
      .array(z.instanceof(File))
      .optional(),
    useDefaultChecklist: z.boolean().optional(),
    /** Alternative to an uploaded file — a pasted link (e.g. a Google Sheet). */
    checklistSheetUrl: z.string().trim().url().optional().or(z.literal("")),
    laundryService: z.enum(["in_unit", "off_site", "none"]),
    laundryLoads: z.coerce.number().int().min(1).optional(),
    /** Asked on both flows. Adds $10/clean to revenue, nothing to cleaner pay. */
    petsAllowed: z.boolean().default(false),
    /**
     * Asked on both flows. Property facts rather than booking facts, so they
     * live on step 2.
     *
     * All three optional on purpose: an existing customer adding a second
     * property shouldn't be blocked by a field that didn't exist last week, and
     * "the customer will let the cleaner in" is a complete answer on its own.
     *
     * entryInstructions is a credential — door, lockbox, gate and garage codes.
     * It must never reach an email, SMS, push payload, notifications row,
     * jobs.notes, addons_snapshot or Stripe metadata.
     */
    entryMethod: z.enum(ENTRY_METHOD_VALUES).optional(),
    entryInstructions: z.string().trim().max(2000).optional(),
    parkingInstructions: z.string().trim().max(2000).optional(),
    /**
     * Which wizard this session belongs to. Routing only — not the value written
     * to properties.service_type, which the completion path sets itself. A form
     * field that could re-label a property is one an attacker can flip.
     */
    serviceType: z.enum(SERVICE_TYPES).optional(),
    hasHotTub: z.boolean().default(false),
    hotTubService: z.boolean(),
    hotTubDrain: z.boolean(),
    hotTubDrainCadence: z
      .enum(["4_weeks", "6_weeks", "2_months", "3_months", "4_months"])
      .optional(),
    subscriptionMonths: z.number().min(1).max(6),
    defaultCheckInTime: z
      .string()
      .regex(
        /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$/,
        "Enter the time guests check in"
      ),
    defaultCheckOutTime: z
      .string()
      .regex(
        /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$/,
        "Enter the time guests check out"
      ),
    iCalUrl: z.string().url("Please enter a valid URL"),
    firstCleanDate: allowNoCleanDate ? z.date().optional() : z.date({
      message: "Please select a valid start date for your first clean.",
    }),
    /**
     * Optional promo code typed at checkout (task 1.8). Never trusted from the
     * client — the discount is always re-resolved server-side against
     * `promo_codes` before the PaymentIntent is created.
     */
    promoCode: z.string().trim().max(64).optional(),
  })
  .refine((data) => emailsMatch(data.email, data.emailConfirm), {
    message: EMAILS_DONT_MATCH,
    path: ["emailConfirm"],
  })
  .refine(
    (data) =>
      !requireChecklist || data.useDefaultChecklist === true ||
      (data.checklistFile !== undefined && data.checklistFile.length > 0) ||
      (data.checklistSheetUrl !== undefined && data.checklistSheetUrl.length > 0),
    {
      message: "Upload a checklist, paste a link, or choose the default checklist",
      path: ["checklistFile"],
    }
  )
  .refine(
    (data) => {
      // Mandatory 7-day setup buffer before the first clean. Calendar-day
      // comparison so a same-day pick of "today + 7" is accepted.
      if (!enforceNotice) return true; // Only for a verified, frozen paid checkout.
      const earliest = new Date();
      earliest.setHours(0, 0, 0, 0);
      earliest.setDate(earliest.getDate() + 7);
      const chosen = new Date(data.firstCleanDate!);
      chosen.setHours(0, 0, 0, 0);
      return chosen.getTime() >= earliest.getTime();
    },
    {
      message: "Your first clean must be at least 7 days from today.",
      path: ["firstCleanDate"],
    }
  )
  .refine(
    (data) => {
      // A laundry service with no load count prices laundry at $0 (and loses
      // the off-site base fee), so the pair must travel together.
      //
      // Guarded on `laundryService` being present because `SignupForm` calls
      // `signupFormSchema.partial().safeParse()` on every step — an unguarded
      // refine would fail steps 1-3, where the field has not been reached yet.
      if (data.laundryService === undefined) return true;
      return !laundryLoadsMissing({
        laundryType: data.laundryService,
        laundryLoads: data.laundryLoads,
      });
    },
    {
      message: LAUNDRY_LOADS_REQUIRED_MESSAGE,
      path: ["laundryLoads"],
    }
  );
}

export const signupFormSchema = createSignupFormSchema(true);
export const paidSignupFormSchema = createSignupFormSchema(false);
export const prepaidSignupFormSchema = createSignupFormSchema(false, true, true);

// The JSON payment request cannot carry a custom checklist File. That file is
// validated during onboarding; all other fresh purchase fields must already be
// persistable before the card can be confirmed. Notice uses the server's Eastern
// check, and accepted checkout recovery precedes this fresh-purchase validation.
export const paymentSignupFormSchema = createSignupFormSchema(false, false).safeExtend({
  sqft: z.number().int("Please enter a whole number of square feet").positive(),
  subscriptionMonths: z.number().int("Please select a whole number of months").min(1).max(6),
});
export const prepaidPaymentSignupFormSchema = createSignupFormSchema(false, false, true).safeExtend({
  sqft: z.number().int("Please enter a whole number of square feet").positive(),
  subscriptionMonths: z.number().int("Please select a whole number of months").min(1).max(6),
});

export type SignupFormData = Partial<z.infer<typeof signupFormSchema>>;

// TypeScript type for the pricing details object
export interface PriceDetails {
  basePrice: number;
  sqftSurcharge: number;
  /** v12 large-property surcharge: +$50 when sq ft is over 1,800. */
  largePropertySurcharge: number;
  laundryCost: number;
  hotTubCost: number;
  /**
   * Item 7's flat pet fee, $10 when the property allows pets and 0 otherwise.
   * Its own field because item 7 requires it to appear as its own line in the
   * customer's price breakdown. Included in `subtotalPerClean`, so the term
   * discount applies to it; 0 whenever an admin price override is in force.
   */
  petFee: number;
  /** Per-clean price before the subscription-term discount. */
  subtotalPerClean: number;
  /** Fractional discount applied for the chosen term (0, 0.10, or 0.15). */
  discountRate: number;
  /** Dollar amount discounted from the per-clean subtotal. */
  discountAmount: number;
  totalPerClean: number;
  /**
   * The property cannot be priced from the rules and needs a manual quote —
   * either it is over the sq ft ceiling, or its bedroom/bathroom combination
   * falls outside the base price matrix or supported automatic staffing.
   */
  isCustomQuote: boolean;
  /**
   * The pricing rules themselves are missing (the rule tables are empty). This
   * is a server misconfiguration, NOT a custom quote — surface it as an error
   * rather than quietly showing $0.
   */
  pricingUnavailable: boolean;
  /**
   * The property has a laundry service but no usable load count, so the price
   * shown is too low (it omits the per-load charge). A data defect on the
   * property, not a property we cannot price — the distinction matters because
   * recurring authorization and interactive charging must both refuse it.
   */
  laundryLoadsMissing: boolean;
  periodicCharges: Array<{
    description: string;
    amount: number;
    cadence?: string;
  }>;
}

export interface StepsProps {
  formData: SignupFormData;
  setFormData: React.Dispatch<React.SetStateAction<SignupFormData>>;
  errors: Record<string, string[] | undefined>;
}
