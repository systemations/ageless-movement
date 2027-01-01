export function isReminderLink(path) {
  return typeof path === 'string'
    && /^\/reminders\/open\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(path);
}
