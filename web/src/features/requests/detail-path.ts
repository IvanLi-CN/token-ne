/** Canonical deep link for one request detail drawer. */
export function requestDetailPath(requestId: string): string {
  return `/live/records?mode=history&request=${encodeURIComponent(requestId)}`;
}
