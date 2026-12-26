/**
 * Sigma Rule Types
 * Based on Sigma specification: https://github.com/SigmaHQ/sigma-specification
 */
import type { SigmaRuleState } from '@logtide/shared';

export type {
  ParsedSigmaRule,
  SigmaDetection,
  SigmaLogSource,
  SigmaRule,
  SigmaSelection,
} from '@logtide/sigma-engine';

/** States in which the engine evaluates a rule, and in which it counts towards the plan limit. */
export const RUNNING_STATES = ['test', 'production'] as const satisfies readonly SigmaRuleState[];

export function isRunning(state: SigmaRuleState): boolean {
  return state === 'test' || state === 'production';
}

/**
 * Conversion result from Sigma to LogTide Alert Rule
 */
export interface SigmaConversionResult {
  success: boolean;
  alertRule?: {
    name: string;
    enabled: boolean;
    service?: string;
    level: string[];
    threshold: number;
    timeWindow: number;
    emailRecipients: string[];
    metadata?: Record<string, any>;
  };
  warnings: string[];
  errors: string[];
  conversionNotes: string;
}

/**
 * Database representation
 */
export interface SigmaRuleRecord {
  id: string;
  organizationId: string;
  projectId?: string;

  // Sigma metadata
  sigmaId?: string;
  title: string;
  description?: string;
  author?: string;
  date?: Date;
  level?: string;
  status?: string;

  // Detection
  logsource: Record<string, any>;
  detection: Record<string, any>;

  // Notifications (independent from alert rules)
  emailRecipients?: string[];
  /** Stored by earlier versions, never called: see webhook-address.ts. */
  webhookUrl?: string;

  // Conversion
  alertRuleId?: string;
  conversionStatus?: 'success' | 'partial' | 'failed';
  conversionNotes?: string;

  /** True only in production. */
  enabled?: boolean;
  state?: SigmaRuleState;

  // Phase 3: SigmaHQ integration
  tags?: string[];
  mitreTactics?: string[];
  mitreTechniques?: string[];
  sigmahqPath?: string;
  sigmahqCommit?: string;
  lastSyncedAt?: Date;

  // Timestamps
  createdAt: Date;
  updatedAt: Date;
}
