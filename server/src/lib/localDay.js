export function localDay(deviceZone, profileZone, now = new Date()) {
  for (const timeZone of [deviceZone, profileZone]) {
    if (typeof timeZone !== 'string' || timeZone.length > 64) continue;
    try {
      return new Intl.DateTimeFormat('sv-SE', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return now.toISOString().slice(0, 10);
}
