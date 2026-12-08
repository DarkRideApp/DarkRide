/** "3 minutes", "1 hour", "5 days": how long ago a client registered itself. */
export function formatAge(registeredAt: string, now: number = Date.now()): string {
  const then = Date.parse(registeredAt);
  if (Number.isNaN(then)) return 'an unknown time';
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (seconds < 60) return 'less than a minute';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return plural(hours, 'hour');
  return plural(Math.floor(hours / 24), 'day');
}
