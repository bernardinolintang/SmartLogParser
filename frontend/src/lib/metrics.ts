import type { ParseResult } from '@/lib/logParser';

/** Alarm events (severity alarm/critical) — matches backend run.alarm_count. */
export function getAlarmCount(result: ParseResult): number {
  return result.alarm_count ?? result.summary.alarms;
}

/** Warning-severity log events — not the same as statistical/structural anomalies. */
export function getWarningCount(result: ParseResult): number {
  return result.warning_count ?? result.summary.warnings;
}
