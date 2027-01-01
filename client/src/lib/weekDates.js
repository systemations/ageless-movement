// Week helpers for the client calendar screens.
//
// localIso gives the calendar date as the user sees it (YYYY-MM-DD in their
// own time zone). Do not use toISOString() for this: it converts to UTC, so
// east of Greenwich it returns the previous day for any time before the UTC
// offset (before 11:00 in Sydney, for example), and a day tile then loads the
// day before it.
export function localIso(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// The seven dates, Monday first, of the week `offset` weeks from this one.
// Each is set to midday so date maths never crosses a daylight saving change.
export function getWeekDates(offset = 0) {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) + offset * 7, 12);
  return Array.from({ length: 7 }, (_, i) => new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i, 12));
}

// "4 to 10 Jan" or "28 Dec to 3 Jan".
export function weekLabel(dates) {
  const first = dates[0];
  const last = dates[6];
  const mon = (d) => d.toLocaleDateString('en-IE', { month: 'short' });
  return first.getMonth() === last.getMonth()
    ? `${first.getDate()} to ${last.getDate()} ${mon(last)}`
    : `${first.getDate()} ${mon(first)} to ${last.getDate()} ${mon(last)}`;
}


export function formatWorkoutTime(time) {
  const [hour, minute] = time.split(':').map(Number);
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
  }).format(new Date(Date.UTC(2000, 0, 1, hour, minute)));
}
