import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { config } from '../../config/index.js';

// Instance-wide ingestion, read from metering_events: every accepted batch of logs, spans and metrics is there with
// its size, whatever the storage engine. Quantities count what was received, also when it was deleted since.

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const INGESTION_RANGES = {
  '1h': { seconds: HOUR, bucketSeconds: 5 * MINUTE },
  '24h': { seconds: DAY, bucketSeconds: HOUR },
  '7d': { seconds: 7 * DAY, bucketSeconds: 6 * HOUR },
  '30d': { seconds: 30 * DAY, bucketSeconds: DAY },
} as const;
export type IngestionRange = keyof typeof INGESTION_RANGES;

const TOP_LIMIT = 20;
const PROBLEM_PROJECTS = 3;

export interface IngestionVolume {
  events: number;
  bytes: number;
}
type Signal = 'logs' | 'spans' | 'metrics';
type Volumes = Record<Signal, IngestionVolume>;

const SIGNAL_TYPES: Record<string, [Signal, keyof IngestionVolume]> = {
  'logs.ingested.events': ['logs', 'events'],
  'logs.ingested.bytes': ['logs', 'bytes'],
  'spans.ingested': ['spans', 'events'],
  'spans.ingested.bytes': ['spans', 'bytes'],
  'metrics.ingested.datapoints': ['metrics', 'events'],
  'metrics.ingested.bytes': ['metrics', 'bytes'],
};

const PROBLEM_TYPES = [
  'ingestion.pii_rejected',
  'ingestion.storage_failed',
  'ingestion.detection_enqueue_failed',
  'ingestion.exception_enqueue_failed',
  'ingestion.identifier_failed',
  'ingestion.pipeline_failed',
  'ingestion.timestamp_skew',
  'ingestion.span_timestamp_skew',
  'ingestion.metric_timestamp_skew',
  'ingestion.spans_sampled_out',
  'ingestion.revoked_key',
];

export interface IngestionSource {
  id: string;
  /** Null when the organization or project does not exist any more. */
  name: string | null;
  logs: number;
  spans: number;
  metrics: number;
  bytes: number;
  lastReceivedAt: string | null;
}

export interface IngestionStats {
  range: IngestionRange;
  from: string;
  to: string;
  bucketSeconds: number;
  /** False with METERING_ENABLED=false: volumes are not recorded and read as zero. */
  meteringEnabled: boolean;
  current: Volumes;
  previous: Volumes;
  lastHour: Volumes;
  timeline: Array<{ bucket: string } & Volumes>;
  organizations: IngestionSource[];
  projects: Array<IngestionSource & { organizationId: string; organizationName: string | null }>;
  problems: Array<{ type: string; count: number; projects: Array<{ id: string; name: string | null; count: number }> }>;
}

const emptyVolumes = (): Volumes => ({
  logs: { events: 0, bytes: 0 },
  spans: { events: 0, bytes: 0 },
  metrics: { events: 0, bytes: 0 },
});

function add(volumes: Volumes, type: string, quantity: number): void {
  const target = SIGNAL_TYPES[type];
  if (target) volumes[target[0]][target[1]] += quantity;
}

async function totals(from: Date, to: Date): Promise<Volumes> {
  const { rows } = await sql<{ type: string; quantity: number }>`
    SELECT type, SUM(quantity)::float8 AS quantity
    FROM metering_events
    WHERE time >= ${from} AND time < ${to} AND type = ANY(${Object.keys(SIGNAL_TYPES)})
    GROUP BY type`.execute(db);
  const volumes = emptyVolumes();
  for (const r of rows) add(volumes, r.type, Number(r.quantity));
  return volumes;
}

export async function getIngestionStats(range: IngestionRange, now: Date = new Date()): Promise<IngestionStats> {
  const { seconds, bucketSeconds } = INGESTION_RANGES[range];
  const rangeMs = seconds * 1000;
  const bucketMs = bucketSeconds * 1000;
  const from = new Date(now.getTime() - rangeMs);

  const [{ rows }, previous, lastHour, names] = await Promise.all([
    // One scan, grouped twice: per bucket for the chart and per project for the lists.
    sql<{
      bucket: Date | null;
      organization_id: string | null;
      project_id: string | null;
      type: string;
      quantity: number;
      last_time: Date;
      per_bucket: boolean;
    }>`
      SELECT bucket, organization_id, project_id, type,
             SUM(quantity)::float8 AS quantity, MAX(time) AS last_time,
             GROUPING(bucket) = 0 AS per_bucket
      FROM (
        SELECT to_timestamp(floor(extract(epoch FROM time) / ${bucketSeconds}::int) * ${bucketSeconds}::int) AS bucket,
               organization_id, project_id, type, quantity, time
        FROM metering_events
        WHERE time >= ${from} AND time < ${now}
          AND type = ANY(${[...Object.keys(SIGNAL_TYPES), ...PROBLEM_TYPES]})
      ) e
      GROUP BY GROUPING SETS ((bucket, type), (organization_id, project_id, type))`.execute(db),
    totals(new Date(from.getTime() - rangeMs), from),
    totals(new Date(now.getTime() - HOUR * 1000), now),
    Promise.all([
      db.selectFrom('organizations').select(['id', 'name']).execute(),
      // tenant-scope-ok: intentional cross-org admin: names of every project for the instance ingestion page
      db.selectFrom('projects').select(['id', 'name']).execute(),
    ]),
  ]);
  const orgNames = new Map(names[0].map((o) => [o.id, o.name]));
  const projectNames = new Map(names[1].map((p) => [p.id, p.name]));

  // Whole buckets only at the start (a cut first one would read as a drop); the last one is still filling.
  const timeline = new Map<number, { bucket: string } & Volumes>();
  for (let t = Math.ceil(from.getTime() / bucketMs) * bucketMs; t <= now.getTime(); t += bucketMs) {
    timeline.set(t, { bucket: new Date(t).toISOString(), ...emptyVolumes() });
  }

  type Source = { volumes: Volumes; last: number; organizationId: string };
  const current = emptyVolumes();
  const byOrg = new Map<string, Source>();
  const byProject = new Map<string, Source>();
  const problems = new Map<string, { count: number; projects: Map<string, number> }>();

  const addTo = (map: Map<string, Source>, id: string, organizationId: string, row: (typeof rows)[number]) => {
    let source = map.get(id);
    if (!source) map.set(id, (source = { volumes: emptyVolumes(), last: 0, organizationId }));
    add(source.volumes, row.type, Number(row.quantity));
    source.last = Math.max(source.last, new Date(row.last_time).getTime());
  };

  for (const row of rows) {
    const quantity = Number(row.quantity);
    const isVolume = row.type in SIGNAL_TYPES;
    if (row.per_bucket) {
      const point = isVolume && row.bucket ? timeline.get(new Date(row.bucket).getTime()) : undefined;
      if (point) add(point, row.type, quantity);
      continue;
    }
    if (isVolume) {
      add(current, row.type, quantity);
      if (row.organization_id) addTo(byOrg, row.organization_id, row.organization_id, row);
      if (row.organization_id && row.project_id) addTo(byProject, row.project_id, row.organization_id, row);
      continue;
    }
    let problem = problems.get(row.type);
    if (!problem) problems.set(row.type, (problem = { count: 0, projects: new Map() }));
    problem.count += quantity;
    if (row.project_id) problem.projects.set(row.project_id, (problem.projects.get(row.project_id) ?? 0) + quantity);
  }

  const ranked = (map: Map<string, Source>, nameOf: Map<string, string>) =>
    [...map.entries()]
      .map(([id, { volumes: v, last, organizationId }]) => ({
        id,
        name: nameOf.get(id) ?? null,
        logs: v.logs.events,
        spans: v.spans.events,
        metrics: v.metrics.events,
        bytes: v.logs.bytes + v.spans.bytes + v.metrics.bytes,
        lastReceivedAt: last > 0 ? new Date(last).toISOString() : null,
        organizationId,
      }))
      .sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id))
      .slice(0, TOP_LIMIT);

  return {
    range,
    from: from.toISOString(),
    to: now.toISOString(),
    bucketSeconds,
    meteringEnabled: config.METERING_ENABLED,
    current,
    previous,
    lastHour,
    timeline: [...timeline.values()],
    organizations: ranked(byOrg, orgNames).map(({ organizationId: _id, ...o }) => o),
    projects: ranked(byProject, projectNames).map((p) => ({
      ...p,
      organizationName: orgNames.get(p.organizationId) ?? null,
    })),
    problems: PROBLEM_TYPES.map((type) => {
      const problem = problems.get(type);
      return {
        type,
        count: problem?.count ?? 0,
        projects: [...(problem?.projects ?? [])]
          .map(([id, count]) => ({ id, name: projectNames.get(id) ?? null, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, PROBLEM_PROJECTS),
      };
    }),
  };
}
