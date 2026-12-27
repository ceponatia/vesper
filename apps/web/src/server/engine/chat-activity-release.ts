/** Release requires the independent language and end-to-end checks in D-521.
 * Only the server test harness substitutes this decision. */
export function naturalActivitiesEnabled(): boolean {
  return false;
}
