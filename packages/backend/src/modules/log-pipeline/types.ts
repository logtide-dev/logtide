export type BuiltinParser = 'nginx' | 'apache' | 'syslog' | 'logfmt' | 'odoo' | 'json';

export interface ParserStep {
  type: 'parser';
  parser: BuiltinParser;
}

export interface GrokStep {
  type: 'grok';
  pattern: string;
  source?: string; // field to parse, default 'message'
}

export interface GeoIpStep {
  type: 'geoip';
  field: string;   // metadata field containing the IP
  target: string;  // output metadata key (e.g. 'geo')
  /** Short country names (USA, UK...) in `<target>_label` and `<target>_hit`. */
  shortCountryNames?: boolean;
  /** When set, writes `<target>_hit` ("label → host - role") if the host field is present. */
  hit?: GeoIpHitOptions;
}

export interface GeoIpHitOptions {
  hostField?: string; // metadata key with the host or URL, default 'http_host'
  roleField?: string; // optional metadata key with a low-cardinality role
}

export type PipelineStep = ParserStep | GrokStep | GeoIpStep;

export interface Pipeline {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  enabled: boolean;
  steps: PipelineStep[];
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatePipelineInput {
  organizationId: string;
  projectId?: string | null;
  name: string;
  description?: string;
  enabled?: boolean;
  steps: PipelineStep[];
}

export interface UpdatePipelineInput {
  name?: string;
  description?: string;
  enabled?: boolean;
  steps?: PipelineStep[];
}

/** Input to the pipeline executor - one log entry */
export interface LogForPipeline {
  id: string;
  time: Date;
  message: string;
  metadata: Record<string, unknown> | null;
}

/** Output: fields to merge into the log's metadata */
export type ExtractedFields = Record<string, unknown>;

export interface StepResult {
  step: PipelineStep;
  extracted: ExtractedFields;
  error?: string;
}

export interface ExecutorResult {
  steps: StepResult[];
  merged: ExtractedFields; // union of all extracted fields
}

/** Where the step that produced a field read its input. */
export interface FieldOrigin {
  /** 'message', or the metadata key that was read. */
  source: 'message' | string;
  /**
   * What `source` names: the text of the log, a key of the received metadata
   * (which can itself be called "message") or a field of an earlier step.
   */
  from: 'message' | 'metadata' | 'extracted';
  stepIndex: number;
}

export interface StepFailure {
  stepIndex: number;
  reason: 'error' | 'timeout' | 'overload';
  /** Logs of the batch the step could not process. */
  count: number;
  /** Text of the first failure. For the preview only: do not store it. */
  message?: string;
}

export interface BatchLogResult {
  merged: ExtractedFields;
  /** One entry per key of `merged`. */
  origins: Record<string, FieldOrigin>;
  /** The text a grok number was read from, when it is not how the number is written (1e3, 007). */
  matched?: Record<string, string>;
  steps: Array<{ extracted: ExtractedFields; error?: string }>;
}

export interface BatchResult {
  /** Same length and order as the logs of the batch. */
  logs: BatchLogResult[];
  failures: StepFailure[];
  /** What masking the fields needs to know, see maskExtractedBatch. */
  run: BatchRunInfo;
}

export interface BatchRunInfo {
  /** The steps as they were when the batch started. */
  steps: PipelineStep[];
  organizationId: string;
  preview: boolean;
  /** Execution time used, and time spent waiting for a grok thread. */
  usedMs: number;
  waitedMs: number;
}
