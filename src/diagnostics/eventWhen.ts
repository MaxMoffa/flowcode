import { t } from "../i18n";

/** "oggi" / "ieri" / "3 dic" for an event time. */
export function eventDay(ms: number, language: string, now: number = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const dayStart = new Date(d);
  dayStart.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - dayStart.getTime()) / 86_400_000);
  if (diff === 0) return t("report.day.today");
  if (diff === 1) return t("report.day.yesterday");
  return d.toLocaleDateString(language, { day: "numeric", month: "short" });
}

/** Local HH:MM. */
export function eventTime(ms: number, language: string): string {
  return new Date(ms).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
}
