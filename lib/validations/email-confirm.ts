/**
 * The "Confirm email" check shared by the vacation-rental and residential
 * booking forms.
 *
 * Both forms also declare this check as a form-level `.refine`, but Zod does
 * not run a form-level refine while step 1 is validated: `.partial()` drops
 * refinements, and an empty later field (a number or date not entered yet)
 * stops them running. The step check therefore calls this directly.
 */

export const EMAILS_DONT_MATCH = "Emails don't match";

function normalise(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** Same mailbox: case and surrounding spaces are ignored. */
export function emailsMatch(
  email: string | null | undefined,
  emailConfirm: string | null | undefined
): boolean {
  return normalise(email) === normalise(emailConfirm);
}

/** True once both boxes hold something and the two addresses differ. */
export function emailConfirmMismatch(
  email: string | null | undefined,
  emailConfirm: string | null | undefined
): boolean {
  return (
    normalise(email) !== "" &&
    normalise(emailConfirm) !== "" &&
    !emailsMatch(email, emailConfirm)
  );
}
