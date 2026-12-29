// Offline PGlite regression tests for residential V2 promo codes & global promo switch.
// Blocks network, dotenv, and hosted Postgres imports; providers and auth are controlled.
const path = require("node:path");
const assert = require("node:assert/strict");

if (process.env.PHASE3A_OFFLINE_BOOTSTRAP === "1") {
  global.fetch = async () => {
    throw Error("Network prohibited");
  };
  for (const name of ["node:http", "node:https"]) {
    const transport = require(name);
    transport.request = transport.get = () => {
      throw Error("Network prohibited");
    };
  }
  require("node:net").Socket.prototype.connect = function () {
    throw Error("Network prohibited");
  };
  const Module = require("node:module");
  const load = Module._load;
  Module._load = function (name, ...args) {
    if (name === "dotenv" || name === "postgres") {
      throw Error("Hosted/env import prohibited: " + name);
    }
    if (name === "next/cache") {
      return { revalidatePath: () => {} };
    }
    return load.call(this, name, ...args);
  };
}

exports.verify = async function (ctx) {
  const { db, pg, schema, seed, contracts, test, replace, root, uuid } = ctx;
  const { eq } = require("drizzle-orm");
  const { formatInTimeZone } = require("date-fns-tz");

  // Ensure inline unique constraints used by ON CONFLICT exist in PGlite.
  await pg.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS test_promo_customers_email_idx ON customers(email);
    CREATE UNIQUE INDEX IF NOT EXISTS test_promo_customers_stripe_idx ON customers(stripe_customer_id);
    CREATE UNIQUE INDEX IF NOT EXISTS test_promo_codes_code_idx ON promo_codes(code);
    CREATE UNIQUE INDEX IF NOT EXISTS test_promo_redemptions_pi_idx ON promo_redemptions(payment_intent_id);
    CREATE UNIQUE INDEX IF NOT EXISTS test_promo_redemptions_code_customer_once_idx
      ON promo_redemptions(promo_code_id, lower(customer_email));
    CREATE UNIQUE INDEX IF NOT EXISTS test_jobs_promo_unauthorized_once_idx
      ON jobs(promo_code_id) WHERE promo_code_id IS NOT NULL AND payment_intent_id IS NULL;
  `);

  const intentMap = new Map();
  const keys = new Map();
  const refundMap = new Map();
  const refundKeys = new Map();
  const management = [];
  const deliveries = [];
  const cleanerMessages = [];
  let nextCreateStatus = "succeeded";
  let isAdminAuth = false;

  const provider = {
    customers: {
      list: async () => ({ data: [] }),
      create: async () => ({ id: `cus_${uuid()}` }),
      retrieve: async (id) => ({ id }),
      update: async (id) => ({ id }),
    },
    paymentMethods: {
      list: async () => ({ data: [{ id: "pm_synthetic" }] }),
    },
    paymentIntents: {
      create: async (input, options) => {
        if (keys.has(options.idempotencyKey)) {
          return keys.get(options.idempotencyKey);
        }
        const status = nextCreateStatus;
        const intent = {
          ...input,
          id: `pi_${uuid()}`,
          client_secret: `cs_${uuid()}`,
          status,
          amount_received: status === "succeeded" ? input.amount : 0,
          latest_charge: {
            id: `ch_${uuid()}`,
            payment_intent: null,
            amount: input.amount,
            currency: "usd",
            amount_refunded: 0,
            refunded: false,
            paid: status === "succeeded",
            captured: status === "succeeded",
          },
        };
        intent.latest_charge.payment_intent = intent.id;
        intentMap.set(intent.id, intent);
        keys.set(options.idempotencyKey, intent);
        return intent;
      },
      retrieve: async (id) => {
        assert.ok(intentMap.has(id), `Missing synthetic PI ${id}`);
        return intentMap.get(id);
      },
      cancel: async (id) => {
        const intent = intentMap.get(id);
        assert.ok(intent, `Missing synthetic PI ${id}`);
        if (
          ![
            "requires_payment_method",
            "requires_confirmation",
            "requires_action",
          ].includes(intent.status)
        ) {
          throw new Error(`Cannot cancel PI in status ${intent.status}`);
        }
        intent.status = "canceled";
        return intent;
      },
    },
    refunds: {
      list: async ({ payment_intent, starting_after, limit = 100 }) => {
        const all = [...refundMap.values()].filter(
          (r) => r.payment_intent === payment_intent,
        );
        const offset = starting_after
          ? all.findIndex((r) => r.id === starting_after) + 1
          : 0;
        return {
          data: all.slice(offset, offset + limit),
          has_more: all.length > offset + limit,
        };
      },
      create: async (input, options) => {
        if (refundKeys.has(options.idempotencyKey)) {
          return refundKeys.get(options.idempotencyKey);
        }
        const intent = intentMap.get(input.payment_intent);
        const refund = {
          id: `re_${uuid()}`,
          amount: input.amount,
          currency: "usd",
          status: "succeeded",
          metadata: input.metadata,
          payment_intent: intent.id,
          charge: intent.latest_charge.id,
        };
        refundMap.set(refund.id, refund);
        refundKeys.set(options.idempotencyKey, refund);
        return refund;
      },
    },
  };

  replace("db/index.ts", {
    db,
    schema,
    getDbOrNull: () => db,
    sequentialQueries: async (...queries) => {
      const results = [];
      for (const query of queries) results.push(await query());
      return results;
    },
  });
  replace("lib/stripe/get-stripe.ts", { getStripe: () => provider });
  replace("lib/services/google-maps/geocoding.ts", {
    geocodeAddressResult: async () => ({
      status: "ok",
      coordinates: { latitude: 28, longitude: -81 },
    }),
  });
  replace("lib/google-maps/serviceArea/index.ts", {
    isPointInServiceArea: () => true,
  });
  replace("lib/services/email.service.ts", {
    sendResidentialBookingConfirmationEmail: async (input) => {
      deliveries.push(input);
      return { success: true };
    },
    sendCancellationEmail: async (input) => {
      deliveries.push(input);
      return { success: true };
    },
  });
  replace("lib/queries/admin-notifications.ts", {
    notifyAdmins: async (input) => {
      management.push(input);
      return 1;
    },
  });
  replace("lib/services/notifications/notify.ts", {
    notifyCleaner: async (input) => {
      cleanerMessages.push(input);
    },
  });
  replace("lib/services/auth/customer-account.service.ts", {
    inviteCustomerToPortalAfterPayment: async () => ({
      success: true,
      emailSent: false,
    }),
  });
  replace("lib/services/payment/void-charge.ts", {
    voidCharge: async () => {
      throw Error("Unexpected voidCharge in residential promo test");
    },
  });
  replace("lib/admin-auth.ts", {
    getAdminAuth: async () => ({
      isAdmin: isAdminAuth,
      actorId: isAdminAuth ? "synthetic-admin" : null,
    }),
  });
  replace("lib/services/create-payment-intent.service.ts", {
    quoteFirstCleanChargeCents: async () => ({
      ok: true,
      priceDetails: {
        basePrice: 200,
        sqftSurcharge: 0,
        largePropertySurcharge: 0,
        laundryCost: 0,
        hotTubCost: 0,
        petFee: 0,
        subtotalPerClean: 200,
        discountRate: 0,
        discountAmount: 0,
        totalPerClean: 200,
        isCustomQuote: false,
        pricingUnavailable: false,
        laundryLoadsMissing: false,
        periodicCharges: [],
      },
      priceBeforeDiscountsCents: 20000,
      chargeBeforePromoCents: 20000,
      firstCleanDiscountPercent: 0,
    }),
  });
  replace("lib/services/pricing/rental-price.service.ts", {
    priceRentalJob: async () => ({
      refusal: null,
      candidate: () => ({
        version: 1,
        amountCents: 20000,
        chargeAmountCents: 20000,
        perCleanCents: 20000,
        drainCents: 0,
        skippedPayment: false,
        overrideMode: null,
        promo: null,
      }),
    }),
  });

  // Clear cached service modules that might have captured earlier mocks.
  for (const rel of [
    "lib/services/promo-code.service.ts",
    "lib/actions/promo.actions.ts",
    "app/api/promo/status/route.ts",
    "app/api/promo/validate/route.ts",
    "app/api/residential/preview-promo/route.ts",
    "lib/services/residential-checkout.service.ts",
    "lib/services/residential-booking.service.ts",
    "lib/services/one-off.service.ts",
    "lib/services/customer-promo.service.ts",
    "lib/services/condition-review.service.ts",
  ]) {
    try {
      delete require.cache[require.resolve(path.join(root, rel))];
    } catch {}
  }

  const promoService = require(
    path.join(root, "lib/services/promo-code.service.ts"),
  );
  const promoActions = require(path.join(root, "lib/actions/promo.actions.ts"));
  const promoStatusRoute = require(
    path.join(root, "app/api/promo/status/route.ts"),
  );
  const promoValidateRoute = require(
    path.join(root, "app/api/promo/validate/route.ts"),
  );
  const residentialPreviewRoute = require(
    path.join(root, "app/api/residential/preview-promo/route.ts"),
  );
  const pricing = require(path.join(root, "lib/pricing/residential.ts"));
  const sales = require(path.join(root, "lib/pricing/residential-sales.ts"));
  const { readResidentialSnapshot } = require(
    path.join(root, "lib/pricing/residential-v2/contracts.ts"),
  );
  const { calculateV2Contribution } = require(
    path.join(root, "lib/pricing/residential-v2/contribution.ts"),
  );
  const { computeCleanerPay } = require(
    path.join(root, "lib/pricing/cleaner-pay.ts"),
  );
  const { MIN_CHARGE_CENTS } = require(
    path.join(root, "lib/pricing/promo-code.ts"),
  );
  const { V2_CONFIG_HASH } = require(
    path.join(root, "lib/pricing/residential-v2/rules.ts"),
  );
  const checkoutService = require(
    path.join(root, "lib/services/residential-checkout.service.ts"),
  );
  const publicBooking = require(
    path.join(root, "lib/services/residential-booking.service.ts"),
  );
  const portal = require(path.join(root, "lib/services/one-off.service.ts"));
  const customerPromo = require(
    path.join(root, "lib/services/customer-promo.service.ts"),
  );
  const conditionReview = require(
    path.join(root, "lib/services/condition-review.service.ts"),
  );

  const base = {
    bedrooms: 1,
    bathrooms: 1,
    sqft: 750,
    cleaningLevel: "standard",
    petsAllowed: false,
    hotTub: "none",
    inUnitLaundryLoads: 0,
  };
  const v2Quote = sales.evaluateResidentialSale(base);
  assert.ok(v2Quote.ok && v2Quote.terms.ruleVersion === "residential-v2");
  const fullAmountCents = v2Quote.terms.amountCents;
  const arrivalWindow = pricing.toPublicResidentialQuote(v2Quote.terms)
    .arrivalWindowKeys[0];

  function makeForm(overrides = {}) {
    const email = `${uuid()}@example.invalid`;
    return {
      ...base,
      pricingVersion: "residential-v2",
      name: "Promo Tester",
      email,
      emailConfirm: email,
      phoneNumber: "2025550199",
      address: "123 Ocean Ave, Orlando, FL",
      isAddressInServiceArea: true,
      cleanDate: "2030-11-04",
      arrivalWindow,
      ...overrides,
    };
  }

  async function seedPromo(code, discountType, discountValue) {
    const [row] = await db
      .insert(schema.promoCodes)
      .values({ code, discountType, discountValue, active: true })
      .returning();
    return row;
  }

  function markPaid(intent) {
    intent.status = "succeeded";
    intent.amount_received = intent.amount;
    intent.latest_charge.paid = true;
    intent.latest_charge.captured = true;
  }

  await test("global promo switch defaults ON, admin auth guards toggle, and status API sets no-store", async () => {
    assert.equal(await promoService.isPromoCodesEnabled(), true);
    const resOn = await promoStatusRoute.GET();
    assert.equal(resOn.status, 200);
    assert.match(resOn.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await resOn.json(), { enabled: true });

    isAdminAuth = false;
    const denied = await promoActions.setPromoCodesEnabledAction(false);
    assert.equal(denied.success, false);
    assert.equal(await promoService.isPromoCodesEnabled(), true);

    isAdminAuth = true;
    const okOff = await promoActions.setPromoCodesEnabledAction(false);
    assert.equal(okOff.success, true);
    assert.equal(await promoService.isPromoCodesEnabled(), false);

    const resOff = await promoStatusRoute.GET();
    assert.deepEqual(await resOff.json(), { enabled: false });

    const okOn = await promoActions.setPromoCodesEnabledAction(true);
    assert.equal(okOn.success, true);
    assert.equal(await promoService.isPromoCodesEnabled(), true);
  });

  await test("global promo switch OFF blocks all new promo entry points but keeps resolvePromoCodeById working", async () => {
    const code = await seedPromo("SAVE20", "percent", 20);
    const f = await seed();
    await db
      .update(schema.properties)
      .set({
        serviceType: "residential_one_time",
        bedCount: 1,
        bathCount: "1",
        sqFt: 750,
      })
      .where(eq(schema.properties.id, f.property.id));
    await db
      .update(schema.customers)
      .set({ stripeCustomerId: `cus_${uuid()}` })
      .where(eq(schema.customers.id, f.property.customerId));

    // Create an eligible upcoming vacation rental job for applyPromoCodeToJob.
    const rental = await seed();
    const [sub] = await db
      .insert(schema.subscriptions)
      .values({
        customerId: rental.property.customerId,
        propertyId: rental.property.id,
        durationMonths: 1,
        status: "active",
        startDate: "2026-01-01",
        endDate: "2027-01-01",
      })
      .returning();
    const [rentalJob] = await db
      .insert(schema.jobs)
      .values({
        propertyId: rental.property.id,
        subscriptionId: sub.id,
        serviceType: "vacation_rental_subscription",
        calendarEventUid: uuid(),
        status: "unassigned",
        checkInTime: new Date(Date.now() + 7 * 86400000),
      })
      .returning();

    await promoService.setPromoCodesEnabled(false);
    try {
      const resolved = await promoService.resolvePromoCodeForAmount(
        "SAVE20",
        fullAmountCents,
        "a@example.invalid",
      );
      assert.equal(resolved.evaluation.valid, false);
      assert.equal(resolved.evaluation.reason, "disabled");
      assert.equal(resolved.promoCodeId, null);

      // Existing attached promo lookup by ID must still work.
      const byId = await promoService.resolvePromoCodeById(
        code.id,
        fullAmountCents,
        "a@example.invalid",
      );
      assert.equal(byId.evaluation.valid, true);

      // /api/promo/validate returns valid: false with disabled message.
      const validateRes = await promoValidateRoute.POST(
        new Request("https://test.invalid/api/promo/validate", {
          method: "POST",
          body: JSON.stringify({
            code: "SAVE20",
            formData: {
              bedrooms: 2,
              bathrooms: 2,
              sqft: 1200,
              laundryService: "none",
              subscriptionMonths: 1,
              email: "a@example.invalid",
            },
          }),
        }),
      );
      const validateJson = await validateRes.json();
      assert.equal(validateJson.valid, false);
      assert.equal(validateRes.status, 200, JSON.stringify(validateJson));
      assert.match(validateJson.message, /unavailable/i);

      // /api/residential/preview-promo refuses while switch is OFF.
      const previewRes = await residentialPreviewRoute.POST(
        new Request("https://test.invalid/api/residential/preview-promo", {
          method: "POST",
          body: JSON.stringify({ code: "SAVE20", formData: makeForm() }),
        }),
      );
      const previewJson = await previewRes.json();
      assert.equal(previewJson.valid, false);
      assert.match(previewJson.message, /unavailable/i);

      // Portal previewOneOffPromoCode refuses.
      const portalPreview = await portal.previewOneOffPromoCode(
        f.property.customerId,
        f.property.id,
        "SAVE20",
        "standard",
        { pricingVersion: "residential-v2", hotTub: "none", inUnitLaundryLoads: 0 },
      );
      assert.equal(portalPreview.valid, false);
      assert.match(portalPreview.message, /unavailable/i);

      // Public createResidentialPaymentIntent refuses.
      const pubRes = await publicBooking.createResidentialPaymentIntent({
        formData: makeForm({ promoCode: "SAVE20" }),
        sessionToken: uuid(),
      });
      assert.equal(pubRes.ok, false);
      assert.match(pubRes.error, /unavailable/i);

      // Portal bookOneOffClean refuses.
      const q = await portal.quoteResidentialOneOff(f.property.customerId, {
        propertyId: f.property.id,
        cleaningLevel: "standard",
        pricingVersion: "residential-v2",
        hotTub: "none",
        inUnitLaundryLoads: 0,
      });
      const portalBook = await portal.bookOneOffClean(f.property.customerId, {
        propertyId: f.property.id,
        date: "2030-11-10",
        cleaningLevel: "standard",
        pricingVersion: "residential-v2",
        hotTub: "none",
        inUnitLaundryLoads: 0,
        quoteIdentity: q.inputIdentity,
        arrivalWindow: q.arrivalWindowKeys[0],
        promoCode: "SAVE20",
      });
      assert.equal(portalBook.success, false);
      assert.match(portalBook.error, /unavailable/i);

      // Recurring applyPromoCodeToJob refuses.
      await assert.rejects(
        () =>
          customerPromo.applyPromoCodeToJob(
            rentalJob.id,
            rental.property.customerId,
            "SAVE20",
          ),
        /unavailable/i,
      );
    } finally {
      await promoService.setPromoCodesEnabled(true);
    }

    // Turning back ON restores preview & application.
    const restored = await promoService.resolvePromoCodeForAmount(
      "SAVE20",
      fullAmountCents,
      "a@example.invalid",
    );
    assert.equal(restored.evaluation.valid, true);
  });

  await test("public residential V2 promo lifecycle cancels unpaid PIs across apply/remove/reapply, preserves accounting/pay/refund, and rejects tampering", async () => {
    const promo = await seedPromo("RESI25", "percent", 25);
    const expectedDiscount = Math.round(fullAmountCents * 0.25);
    const expectedCharged = fullAmountCents - expectedDiscount;
    const token = uuid();
    const baseForm = makeForm({
      unusualConditions: true,
      conditionDescription: "Synthetic condition for promo refund test",
    });

    nextCreateStatus = "requires_payment_method";
    try {
      // Gen 1: full price unpaid
      const g1 = await publicBooking.createResidentialPaymentIntent({
        formData: baseForm,
        sessionToken: token,
      });
      assert.ok(g1.ok, JSON.stringify(g1));
      assert.equal(g1.amountInCents, fullAmountCents);
      assert.equal(g1.promoDiscountCents, 0);
      const pi1 = [...intentMap.values()].at(-1);

      // Gen 2: apply promo -> gen 1 canceled
      const g2 = await publicBooking.createResidentialPaymentIntent({
        formData: { ...baseForm, promoCode: "RESI25" },
        sessionToken: token,
      });
      assert.ok(g2.ok, JSON.stringify(g2));
      assert.equal(g2.amountInCents, expectedCharged);
      assert.equal(g2.promoDiscountCents, expectedDiscount);
      assert.equal(g2.priceBeforeDiscountCents, fullAmountCents);
      assert.equal(pi1.status, "canceled");
      const pi2 = [...intentMap.values()].at(-1);
      assert.notEqual(pi2.id, pi1.id);

      // Gen 3: remove promo -> gen 2 canceled
      const g3 = await publicBooking.createResidentialPaymentIntent({
        formData: baseForm,
        sessionToken: token,
      });
      assert.ok(g3.ok, JSON.stringify(g3));
      assert.equal(g3.amountInCents, fullAmountCents);
      assert.equal(pi2.status, "canceled");
      const pi3 = [...intentMap.values()].at(-1);

      // Gen 4: re-apply promo -> gen 3 canceled
      const g4 = await publicBooking.createResidentialPaymentIntent({
        formData: { ...baseForm, promoCode: "resi25" },
        sessionToken: token,
      });
      assert.ok(g4.ok, JSON.stringify(g4));
      assert.equal(g4.amountInCents, expectedCharged);
      assert.equal(pi3.status, "canceled");
      const pi4 = [...intentMap.values()].at(-1);

      const attempt4 = await db.query.residentialCheckoutAttempts.findFirst({
        where: eq(schema.residentialCheckoutAttempts.paymentIntentId, pi4.id),
      });
      assert.equal(attempt4.generation, 4);
      assert.deepEqual(attempt4.terms.promo, {
        promoCodeId: promo.id,
        code: "RESI25",
        discountCents: expectedDiscount,
      });

      // Paid PI cannot be superseded when promo changes.
      markPaid(pi4);
      const locked = await publicBooking.createResidentialPaymentIntent({
        formData: baseForm,
        sessionToken: token,
      });
      assert.equal(locked.ok, false);
      assert.equal(pi4.status, "succeeded");

      // Tampered PI metadata mismatching pinnedCheckout.terms.promo is rejected.
      const savedDiscount = pi4.metadata.promo_discount_cents;
      pi4.metadata.promo_discount_cents = "0";
      const tampered = await publicBooking.completeResidentialBooking(
        { ...baseForm, promoCode: "RESI25" },
        pi4.id,
      );
      assert.equal(tampered.success, false);
      pi4.metadata.promo_discount_cents = savedDiscount;

      // Turn global switch OFF AFTER payment — recovery/completion must still succeed
      // even if client formData omitted promoCode (server trusts pinned checkout + PI metadata).
      await promoService.setPromoCodesEnabled(false);
      const completed = await publicBooking.completeResidentialBooking(
        baseForm,
        pi4.id,
      );
      await promoService.setPromoCodesEnabled(true);
      assert.ok(completed.success, JSON.stringify(completed));

      const job = await db.query.jobs.findFirst({
        where: eq(schema.jobs.id, completed.data.job.id),
      });
      assert.equal(job.promoCodeId, promo.id);
      const rp = job.addonsSnapshot.residentialPricing;
      assert.equal(rp.quotedAmountCents, fullAmountCents);
      assert.equal(rp.promoDiscountCents, expectedDiscount);
      assert.equal(rp.amountChargedCents, expectedCharged);
      assert.equal(rp.compedCents, 0);
      assert.equal(rp.exception, null);

      const snapshot = readResidentialSnapshot(job.addonsSnapshot);
      assert.equal(snapshot.kind, "v2");

      // Admin notification reflects actual charged amount.
      assert.ok(
        management
          .at(-1)
          .message.includes(`$${(expectedCharged / 100).toFixed(2)}`),
      );

      // Redemption recorded once.
      const redemptions = await db
        .select()
        .from(schema.promoRedemptions)
        .where(eq(schema.promoRedemptions.paymentIntentId, pi4.id));
      assert.equal(redemptions.length, 1);
      assert.equal(redemptions[0].discountAmountCents, expectedDiscount);
      assert.equal(redemptions[0].finalAmountCents, expectedCharged);
      const [promoRow] = await db
        .select()
        .from(schema.promoCodes)
        .where(eq(schema.promoCodes.id, promo.id));
      assert.equal(promoRow.redemptionCount, 1);

      // Contribution reflects discounted revenue & full quoted revenue; not owner_comp.
      const contribution = calculateV2Contribution({
        paymentStatus: "captured",
        addonsSnapshot: job.addonsSnapshot,
        cleaners: [],
        payouts: [],
      });
      assert.equal(contribution.revenueCents, expectedCharged);
      assert.equal(contribution.quotedRevenueCents, fullAmountCents);
      assert.equal(contribution.contribution.exception, null);

      // Cleaner pay remains $19/hr with $55 base minimum untouched by promo.
      const assignmentTerms = {
        version: "residential-v2",
        configHash: V2_CONFIG_HASH,
        policyRevision: "flat_1900_min_5500",
        hourlyRateCents: 1900,
        minimumBaseCents: 5500,
        baseHours: rp.expectedHoursPerCleaner,
        leadHours: 0,
        addonLead: false,
        hotTub: "none",
        inUnitLaundryLoads: 0,
      };
      const pay = computeCleanerPay({
        residentialPricing: rp,
        assignmentTerms,
        expectedHours: rp.expectedHoursPerCleaner,
        hourlyRateCents: 9999,
        role: "primary",
      });
      assert.equal(pay.basePay, 55);
      assert.equal(pay.total, 55);

      // Condition review rejection refunds ONLY amountChargedCents.
      const rej = await conditionReview.actOnConditionReview(
        job.id,
        "synthetic-admin",
        { action: "reject", reason: "Unsafe synthetic test condition." },
      );
      assert.equal(rej.status, "refunded", JSON.stringify(rej));
      const refunds = [...refundMap.values()].filter(
        (r) => r.payment_intent === pi4.id,
      );
      assert.equal(refunds.length, 1);
      assert.equal(refunds[0].amount, expectedCharged);
    } finally {
      nextCreateStatus = "succeeded";
      await promoService.setPromoCodesEnabled(true);
    }
  });

  await test("processing PI, unbound attempt, and completed job cannot be superseded", async () => {
    await seedPromo("SWAP10", "percent", 10);

    // 1. processing and requires_capture PIs
    for (const status of ["processing", "requires_capture"]) {
      nextCreateStatus = status;
      try {
        const token = uuid();
        const f = makeForm();
        const g1 = await publicBooking.createResidentialPaymentIntent({
          formData: f,
          sessionToken: token,
        });
        assert.ok(g1.ok);
        const blocked = await publicBooking.createResidentialPaymentIntent({
          formData: { ...f, promoCode: "SWAP10" },
          sessionToken: token,
        });
        assert.equal(blocked.ok, false);
      } finally {
        nextCreateStatus = "succeeded";
      }
    }

    // 2. unbound attempt (paymentIntentId: null)
    const unboundSlot = checkoutService.residentialCheckoutSlot("public", [
      uuid(),
    ]);
    await checkoutService.prepareResidentialCheckout({
      slotKey: unboundSlot,
      requestIdentity: "id-1",
      terms: v2Quote.terms,
      amountChargedCents: fullAmountCents,
      stripe: provider,
    });
    await assert.rejects(
      () =>
        checkoutService.prepareResidentialCheckout({
          slotKey: unboundSlot,
          requestIdentity: "id-2",
          terms: v2Quote.terms,
          amountChargedCents: fullAmountCents,
          stripe: provider,
        }),
      /already started/,
    );

    // 3. completed (non-canceled) job linked to attempt
    const issuedSlot = checkoutService.residentialCheckoutSlot("public", [
      uuid(),
    ]);
    const att = await checkoutService.prepareResidentialCheckout({
      slotKey: issuedSlot,
      requestIdentity: "id-issued-1",
      terms: v2Quote.terms,
      amountChargedCents: fullAmountCents,
      stripe: provider,
    });
    const issuedPi = await checkoutService.getOrCreateResidentialCheckoutPayment(
      att,
      provider,
      async (key) =>
        provider.paymentIntents.create(
          {
            amount: fullAmountCents,
            currency: "usd",
            metadata: {
              residential_checkout_attempt: att.id,
              request_identity: "id-issued-1",
            },
          },
          { idempotencyKey: key },
        ),
    );
    issuedPi.status = "requires_payment_method";
    const f = await seed();
    const staffing = pricing.buildResidentialJobStaffing(
      v2Quote.terms,
      fullAmountCents,
    );
    await contracts.insertIssuedJobs(db, [
      {
        propertyId: f.property.id,
        serviceType: "residential_one_time",
        jobSource: "public_residential_booking",
        calendarEventUid: uuid(),
        status: "completed",
        checkInTime: new Date(Date.now() - 86400000),
        checkOutTime: new Date(Date.now() - 80000000),
        expectedHours: staffing.expectedHours,
        addonsSnapshot: staffing.addonsSnapshot,
        checklistSnapshot: { items: [], version: 1 },
        paymentIntentId: issuedPi.id,
        residentialCheckoutAttemptId: att.id,
      },
    ]);
    await assert.rejects(
      () =>
        checkoutService.prepareResidentialCheckout({
          slotKey: issuedSlot,
          requestIdentity: "id-issued-2",
          terms: v2Quote.terms,
          amountChargedCents: fullAmountCents,
          stripe: provider,
        }),
      /already started/,
    );
  });

  await test("100% promo caps at MIN_CHARGE_CENTS and corrupt V2 promo/comp snapshots throw", async () => {
    await seedPromo("FREE100", "percent", 100);
    const res = await publicBooking.createResidentialPaymentIntent({
      formData: makeForm({ promoCode: "FREE100" }),
      sessionToken: uuid(),
    });
    assert.ok(res.ok, JSON.stringify(res));
    assert.equal(res.amountInCents, MIN_CHARGE_CENTS);
    assert.equal(res.promoDiscountCents, fullAmountCents - MIN_CHARGE_CENTS);

    // buildResidentialJobStaffing rejects promo leaving < MIN_CHARGE_CENTS
    assert.throws(
      () =>
        pricing.buildResidentialJobStaffing(
          v2Quote.terms,
          MIN_CHARGE_CENTS - 1,
          fullAmountCents - MIN_CHARGE_CENTS + 1,
          0,
        ),
      /minimum charge/,
    );
    // buildResidentialJobStaffing rejects partial comp
    assert.throws(
      () =>
        pricing.buildResidentialJobStaffing(
          v2Quote.terms,
          100,
          0,
          fullAmountCents - 100,
        ),
      /partial comp/,
    );
    // readResidentialSnapshot rejects corrupt promo exceeding floor
    const validSnap = pricing.buildResidentialJobStaffing(
      v2Quote.terms,
      MIN_CHARGE_CENTS,
      fullAmountCents - MIN_CHARGE_CENTS,
      0,
    ).addonsSnapshot;
    assert.equal(readResidentialSnapshot(validSnap).kind, "v2");
    const corruptPromo = structuredClone(validSnap);
    corruptPromo.residentialPricing.amountChargedCents = MIN_CHARGE_CENTS - 1;
    corruptPromo.residentialPricing.promoDiscountCents =
      fullAmountCents - MIN_CHARGE_CENTS + 1;
    assert.throws(() => readResidentialSnapshot(corruptPromo), /Corrupt/);

    const corruptComp = structuredClone(validSnap);
    corruptComp.residentialPricing.promoDiscountCents = 0;
    corruptComp.residentialPricing.amountChargedCents = 100;
    corruptComp.residentialPricing.compedCents = fullAmountCents - 100;
    corruptComp.residentialPricing.exception = "owner_comp";
    assert.throws(() => readResidentialSnapshot(corruptComp), /Corrupt/);
  });

  await test("portal one-off residential V2 promo works, recovers after switch off/deactivation, and refuses changed promo with 409", async () => {
    const promo = await seedPromo("PORTAL15", "fixed", 1500);
    const f = await seed();
    await db
      .update(schema.properties)
      .set({
        serviceType: "residential_one_time",
        bedCount: 1,
        bathCount: "1",
        sqFt: 750,
      })
      .where(eq(schema.properties.id, f.property.id));
    await db
      .update(schema.customers)
      .set({ stripeCustomerId: `cus_${uuid()}` })
      .where(eq(schema.customers.id, f.property.customerId));

    const preview = await portal.previewOneOffPromoCode(
      f.property.customerId,
      f.property.id,
      "PORTAL15",
      "standard",
      { pricingVersion: "residential-v2", hotTub: "none", inUnitLaundryLoads: 0 },
    );
    assert.equal(preview.valid, true, JSON.stringify(preview));
    assert.equal(preview.discountCents, 1500);
    assert.equal(preview.finalAmountCents, fullAmountCents - 1500);

    const q = await portal.quoteResidentialOneOff(f.property.customerId, {
      propertyId: f.property.id,
      cleaningLevel: "standard",
      pricingVersion: "residential-v2",
      hotTub: "none",
      inUnitLaundryLoads: 0,
    });
    const bookingInput = {
      propertyId: f.property.id,
      date: "2030-11-15",
      cleaningLevel: "standard",
      pricingVersion: "residential-v2",
      hotTub: "none",
      inUnitLaundryLoads: 0,
      quoteIdentity: q.inputIdentity,
      arrivalWindow: q.arrivalWindowKeys[0],
      promoCode: "PORTAL15",
    };

    const created = await portal.bookOneOffClean(
      f.property.customerId,
      bookingInput,
    );
    assert.ok(created.success, JSON.stringify(created));
    assert.equal(created.amountCents, fullAmountCents - 1500);
    assert.equal(created.promoCode, "PORTAL15");
    assert.equal(created.promoDiscountCents, 1500);

    const job = await db.query.jobs.findFirst({
      where: eq(schema.jobs.id, created.jobId),
    });
    assert.equal(job.promoCodeId, promo.id);
    assert.equal(job.addonsSnapshot.residentialPricing.promoDiscountCents, 1500);
    assert.equal(
      job.addonsSnapshot.residentialPricing.amountChargedCents,
      fullAmountCents - 1500,
    );
    assert.equal(job.addonsSnapshot.residentialPricing.compedCents, 0);
    assert.equal(job.addonsSnapshot.residentialPricing.exception, null);
    assert.equal(readResidentialSnapshot(job.addonsSnapshot).kind, "v2");

    // Disable switch & deactivate promo — replay/recovery must still succeed.
    await promoService.setPromoCodesEnabled(false);
    await promoService.setPromoCodeActive(promo.id, false);
    try {
      const replay = await portal.bookOneOffClean(
        f.property.customerId,
        bookingInput,
      );
      assert.ok(replay.success, JSON.stringify(replay));
      assert.equal(replay.jobId, created.jobId);

      // Changed / removed promo returns 409.
      const removed = await portal.bookOneOffClean(f.property.customerId, {
        ...bookingInput,
        promoCode: undefined,
      });
      assert.equal(removed.success, false);
      assert.equal(removed.status, 409);

      const changed = await portal.bookOneOffClean(f.property.customerId, {
        ...bookingInput,
        promoCode: "OTHER",
      });
      assert.equal(changed.success, false);
      assert.equal(changed.status, 409);
    } finally {
      await promoService.setPromoCodesEnabled(true);
      await promoService.setPromoCodeActive(promo.id, true);
    }

    // Also test unbound recovery when job wasn't saved yet after payment succeeded.
    const recoveryDate = "2030-11-16";
    const slotKey = checkoutService.residentialCheckoutSlot("portal", [
      f.property.customerId,
      f.property.id,
      recoveryDate,
    ]);
    const promo2 = await seedPromo("RECOV10", "percent", 10);
    const disc2 = Math.round(fullAmountCents * 0.1);
    const recInput = {
      ...bookingInput,
      date: recoveryDate,
      promoCode: "RECOV10",
    };
    const { residentialPaymentIdentity } = require(
      path.join(root, "lib/pricing/residential-payment-identity.ts"),
    );
    const owner = await db.query.customers.findFirst({
      where: eq(schema.customers.id, f.property.customerId),
    });
    const reqId = residentialPaymentIdentity({
      inputIdentity: q.inputIdentity,
      email: owner.email,
      address: f.property.address,
      cleanDate: recoveryDate,
      arrivalWindow: q.arrivalWindowKeys[0],
      amountCents: fullAmountCents - disc2,
      promoCode: "RECOV10",
      promoDiscountCents: disc2,
    });
    const attempt = await checkoutService.prepareResidentialCheckout({
      slotKey,
      requestIdentity: reqId,
      terms: {
        ...v2Quote.terms,
        promo: { promoCodeId: promo2.id, code: "RECOV10", discountCents: disc2 },
      },
      amountChargedCents: fullAmountCents - disc2,
    });
    await checkoutService.getOrCreateResidentialCheckoutPayment(
      attempt,
      provider,
      async (key) =>
        provider.paymentIntents.create(
          {
            amount: fullAmountCents - disc2,
            currency: "usd",
            metadata: {
              residential_checkout_attempt: attempt.id,
              request_identity: reqId,
            },
          },
          { idempotencyKey: key },
        ),
    );
    // Switch OFF and deactivate code after payment succeeded, before job row exists!
    await promoService.setPromoCodesEnabled(false);
    await promoService.setPromoCodeActive(promo2.id, false);
    try {
      const recovered = await portal.bookOneOffClean(
        f.property.customerId,
        recInput,
      );
      assert.ok(recovered.success, JSON.stringify(recovered));
      assert.equal(recovered.amountCents, fullAmountCents - disc2);
      assert.equal(recovered.promoCode, "RECOV10");
      assert.equal(recovered.promoDiscountCents, disc2);
    } finally {
      await promoService.setPromoCodesEnabled(true);
      await promoService.setPromoCodeActive(promo2.id, true);
    }
  });

  await test("portal skipPayment refuses promo without burning redemption, and /api/promo/status returns 503 when DB unavailable", async () => {
    const promo = await seedPromo("COMP10", "percent", 10);
    const f = await seed();
    await db
      .update(schema.properties)
      .set({
        serviceType: "residential_one_time",
        bedCount: 1,
        bathCount: "1",
        sqFt: 750,
      })
      .where(eq(schema.properties.id, f.property.id));
    await db
      .update(schema.customers)
      .set({ skipPayment: true })
      .where(eq(schema.customers.id, f.property.customerId));

    const q = await portal.quoteResidentialOneOff(f.property.customerId, {
      propertyId: f.property.id,
      cleaningLevel: "standard",
      pricingVersion: "residential-v2",
      hotTub: "none",
      inUnitLaundryLoads: 0,
    });
    const refused = await portal.bookOneOffClean(f.property.customerId, {
      propertyId: f.property.id,
      date: "2030-11-20",
      cleaningLevel: "standard",
      pricingVersion: "residential-v2",
      hotTub: "none",
      inUnitLaundryLoads: 0,
      quoteIdentity: q.inputIdentity,
      arrivalWindow: q.arrivalWindowKeys[0],
      promoCode: "COMP10",
    });
    assert.equal(refused.success, false);
    assert.match(refused.error, /comped/i);
    const [promoRow] = await db
      .select()
      .from(schema.promoCodes)
      .where(eq(schema.promoCodes.id, promo.id));
    assert.equal(promoRow.redemptionCount, 0);

    // /api/promo/status returns 503 when database unavailable.
    replace("db/index.ts", {
      db,
      schema,
      getDbOrNull: () => null,
      sequentialQueries: async (...queries) => {
        const results = [];
        for (const query of queries) results.push(await query());
        return results;
      },
    });
    delete require.cache[
      require.resolve(path.join(root, "app/api/promo/status/route.ts"))
    ];
    const downStatusRoute = require(
      path.join(root, "app/api/promo/status/route.ts"),
    );
    const downRes = await downStatusRoute.GET();
    assert.equal(downRes.status, 503);
    assert.match(downRes.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await downRes.json(), { enabled: false });
  });
};

if (require.main === module) {
  const Module = require("node:module");
  const origLoad = Module._load;
  const env = { ...process.env, PHASE3A_OFFLINE_BOOTSTRAP: "1" };
  for (const key of Object.keys(env)) {
    if (/database|postgres|supabase|stripe|resend|twilio|vapid/i.test(key)) {
      delete env[key];
    }
  }
  const run = require("node:child_process").spawnSync(
    process.execPath,
    [
      "--require",
      __filename,
      path.join(__dirname, "test-job-execution.cjs"),
      "--with-schedule-upgrade",
      "--phase2c",
    ],
    {
      env: { ...env, RUN_RESIDENTIAL_PROMO_TESTS: "1" },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  process.exitCode = run.status ?? 1;
} else if (process.env.RUN_RESIDENTIAL_PROMO_TESTS === "1") {
  const Module = require("node:module");
  const origLoad = Module._load;
  Module._load = function (name, parent, isMain) {
    const mod = origLoad.call(this, name, parent, isMain);
    if (name === "./test-phase2c-integration.cjs" && mod && typeof mod.verify === "function" && !mod.__promoWrapped) {
      const origVerify = mod.verify;
      const wrapped = {
        ...mod,
        __promoWrapped: true,
        verify: async (ctx) => {
          await origVerify(ctx);
          await exports.verify(ctx);
        },
      };
      return wrapped;
    }
    return mod;
  };
}
