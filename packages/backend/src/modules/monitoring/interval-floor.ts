/**
 * A monitor is due when it was never checked, or when its effective interval
 * has elapsed. The effective interval is the larger of the monitor's own
 * interval and the organization's floor, so a floor applied after a monitor
 * was created also slows down that monitor.
 */
export function isDueWithFloor(
  lastCheckedAt: Date | null,
  intervalSeconds: number,
  floorSeconds: number | null,
  now: Date
): boolean {
  if (!lastCheckedAt) return true;
  const effective = Math.max(intervalSeconds, floorSeconds ?? 0);
  return now.getTime() - lastCheckedAt.getTime() >= effective * 1000;
}
