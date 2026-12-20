/** Pipelines only run on the TimescaleDB engine for now. */
export function pipelinesNotApplied(engine: string | null | undefined): boolean {
  return engine === 'clickhouse' || engine === 'mongodb';
}

export function engineLabel(engine: string | null | undefined): string {
  if (engine === 'clickhouse') return 'ClickHouse';
  if (engine === 'mongodb') return 'MongoDB';
  return 'TimescaleDB';
}
