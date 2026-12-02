/**
 * Customer-facing agreement texts for rental purchases. One source so the public
 * signup and the portal unit activation show the same words (3A consent; 3B M1).
 */

/** Shown before the first-clean prepayment (moved verbatim from Step7Payment). */
export const RENTAL_FIRST_CLEAN_CONSENT =
  "I authorize CleanNami to save this payment method and charge accepted scheduled-clean amounts after completion, and the full scheduled price for customer cancellations less than 24 hours before start. At least 24 hours before start there is no late fee. This purchase funds first-clean credit for this property, preserved on cancellation/rescheduling or term end; late fees are separate. Standard refunds require an approved exception. Changed scope requiring extra payment will be presented for approval.";

/** Shown before activating later units on the saved card (3B FR-A2.10; D01.3b). */
export const LATER_UNIT_CONSENT =
  "I authorize CleanNami to charge my saved payment method for each selected unit's completed cleans, at each unit's own price, and the full scheduled price for customer cancellations less than 24 hours before start. No payment is taken now and there is no additional prepayment. Each unit has the term shown and a 30-day minimum, and its first clean is its first guest checkout on or after today.";
