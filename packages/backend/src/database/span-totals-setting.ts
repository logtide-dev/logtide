/**
 * Whether ClickHouse keeps hourly span totals (1.9.0). Opt-in with
 * CLICKHOUSE_SPAN_TOTALS=true: they pay off only for dense projects and cost
 * every install insert CPU, disk and delete time. SPAN_TOTALS=false turns the
 * totals off on every engine and wins.
 */
export function clickHouseSpanTotals(env: NodeJS.ProcessEnv): boolean {
  if (env.SPAN_TOTALS === 'false') return false;
  return env.CLICKHOUSE_SPAN_TOTALS === 'true';
}
