import { SigmaDetectionEngine, type LogEntry } from '../../sigma/detection-engine.js';
import { loadLogsourceResolver } from '../../sigma/logsource/mapping-service.js';
import { viewOf, type LogsourceResolver } from '../../sigma/logsource/resolver.js';
import { loadEntityContext } from './context.js';
import { entitiesOf, type DetectionEntity, type EntityContext } from './entity.js';

/** A log as the rule that matched it saw it. */
export interface LogReading {
  /** Flattened, with the names the field aliases add. */
  fields: Record<string, any>;
  primary: DetectionEntity;
  all: DetectionEntity[];
}

/**
 * `quiet` is the one of the match. A quiet match may come from a mapping or an
 * alias still in its quiet period; a loud one never does, and is not grouped
 * by what they say either: until then they change no incident.
 */
export type LogReader = (log: LogEntry, quiet: boolean) => LogReading;

export function createLogReader(context: EntityContext, resolver: LogsourceResolver | null): LogReader {
  const known = new WeakMap<LogEntry, { quiet?: LogReading; loud?: LogReading }>();
  return (log, quiet) => {
    let readings = known.get(log);
    if (!readings) known.set(log, (readings = {}));
    const which = quiet ? 'quiet' : 'loud';
    const done = readings[which];
    if (done) return done;

    const service = resolver && log.service ? resolver(log.service) : undefined;
    const logsource = (quiet ? service?.full : service?.mature) ?? null;
    let fields = SigmaDetectionEngine.flatten(log);
    if (logsource) fields = viewOf(logsource, fields);
    const mapped = logsource ? { view: fields, names: [...logsource.aliases.keys()] } : undefined;
    return (readings[which] = { fields, ...entitiesOf(log, { ...context, mapped }) });
  };
}

/** Reader for the logs of one project: its proxies, mappings and aliases. */
export async function loadLogReader(organizationId: string, projectId: string | null): Promise<LogReader> {
  const [context, resolver] = await Promise.all([
    loadEntityContext(organizationId, projectId),
    loadLogsourceResolver(organizationId, projectId ?? undefined),
  ]);
  return createLogReader(context, resolver);
}
