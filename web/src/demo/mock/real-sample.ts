/**
 * Production magnitudes for the demo runtime, taken from one real successful
 * request (01a24b61-ab9b-7059-b46e-46fdfaae0bf2 on the live deployment): prompt
 * caching carries most of the input, output is a few hundred tokens, and a long
 * prompt takes about twelve seconds. The rates are that request's own price
 * revision, so the demo's token split, money and timings describe one coherent
 * request instead of several unrelated round numbers.
 *
 * Kept beside the fixtures rather than inside them: the file is at its line
 * budget, and this sample is a fact about production, not a fixture definition.
 */
export const REAL = {
  input: 197_111,
  cached: 196_096,
  textInput: 1_015,
  output: 587,
  reasoning: 1,
  total: 197_698,
  ttft: 6_494,
  duration: 11_850,
  attemptTtfb: 6_465,
  attempt: 11_821,
  requestBytes: 1_024_312,
  responseBytes: 46_294,
  cost: 0.002382,
  failedDuration: 9_982,
  rateInput: 0.3,
  rateCached: 0.007,
  rateOutput: 1.2,
} as const;

/**
 * Microdollar-rounded dollars, the shape the usage API returns.
 *
 * The price revisions carry at most six decimals, so scaling the rate to whole
 * microdollars keeps every operand an integer and makes the half-up rounding
 * exact. Rounding the binary double instead is not equivalent: `1_015 × 0.3` is
 * exactly 304.5 microdollars, which the API rounds up to 305, so the parts must
 * not come out one microdollar short of the total.
 */
export function realUsd(tokens: number, ratePerMtok: number) {
  const scaled = tokens * Math.round(ratePerMtok * 1_000_000);
  const micros = Math.floor((scaled + 500_000) / 1_000_000);
  return (micros / 1_000_000).toFixed(6);
}
