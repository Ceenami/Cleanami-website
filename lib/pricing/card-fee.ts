/** Card processing estimate from the residential v2 workbook rule: 2.9 % + $0.30
 * (3B M3 pay-override preview, FR-A9.6). An estimate for contribution only; never
 * charged or deducted. */
export function estimatedStripeFeeCents(chargeCents: number): number {
  return chargeCents > 0 ? Math.round(chargeCents * 0.029) + 30 : 0;
}
