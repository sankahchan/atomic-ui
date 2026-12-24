/**
 * Pure helpers for bulk server-migration progress snapshots.
 *
 * These functions stay free of I/O so unit tests can cover percent math,
 * per-key status transitions, partial failures, and interrupted jobs.
 */

import type { MigrationKeyResult, MigrationResult } from '@/lib/services/server-migration';

export const MIGRATION_JOB_STATUSES = ['queued', 'running', 'completed', 'failed'] as const;
export type MigrationJobStatus = (typeof MIGRATION_JOB_STATUSES)[number];

export const MIGRATION_KEY_LIVE_STATUSES = ['pending', 'running', 'success', 'failed'] as const;
export type MigrationKeyLiveStatus = (typeof MIGRATION_KEY_LIVE_STATUSES)[number];

export const MIGRATION_JOB_INTERRUPT_GRACE_MS = 20_000;
export const MAX_STORED_MIGRATION_JOBS = 12;

export interface MigrationJobKey {
  id: string;
  name: string;
}

export interface MigrationProgressSnapshot {
  jobId: string;
  status: MigrationJobStatus;
  sourceServerId: string;
  targetServerId: string;
  deleteFromSource: boolean;
  keyIds: string[];
  total: number;
  processed: number;
  migrated: number;
  failed: number;
  percent: number;
  currentKeyId: string | null;
  currentKeyName: string | null;
  results: MigrationKeyResult[];
  keyStatuses: Record<string, MigrationKeyLiveStatus>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  createdByUserId: string | null;
}

export function isMigrationJobTerminal(status: MigrationJobStatus): boolean {
  return status === 'completed' || status === 'failed';
}

export function computeMigrationPercent(
  processed: number,
  total: number,
  status: MigrationJobStatus,
): number {
  if (total <= 0) {
    return isMigrationJobTerminal(status) ? 100 : 0;
  }

  const raw = Math.round((Math.max(0, processed) / total) * 100);
  if (isMigrationJobTerminal(status)) {
    return Math.min(100, Math.max(0, raw));
  }

  // Keep the bar below 100% until the job itself finishes so the UI
  // never looks complete while the last bookkeeping step is still running.
  return Math.min(99, Math.max(0, raw));
}

export function createMigrationJobSnapshot(input: {
  jobId: string;
  sourceServerId: string;
  targetServerId: string;
  deleteFromSource: boolean;
  keys: MigrationJobKey[];
  createdByUserId?: string | null;
  now?: Date;
}): MigrationProgressSnapshot {
  const nowIso = (input.now ?? new Date()).toISOString();
  const keyStatuses: Record<string, MigrationKeyLiveStatus> = {};
  for (const key of input.keys) {
    keyStatuses[key.id] = 'pending';
  }

  return {
    jobId: input.jobId,
    status: 'queued',
    sourceServerId: input.sourceServerId,
    targetServerId: input.targetServerId,
    deleteFromSource: input.deleteFromSource,
    keyIds: input.keys.map((key) => key.id),
    total: input.keys.length,
    processed: 0,
    migrated: 0,
    failed: 0,
    percent: computeMigrationPercent(0, input.keys.length, 'queued'),
    currentKeyId: null,
    currentKeyName: null,
    results: [],
    keyStatuses,
    error: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
    createdByUserId: input.createdByUserId ?? null,
  };
}

function touchSnapshot(
  snapshot: MigrationProgressSnapshot,
  now: Date = new Date(),
): MigrationProgressSnapshot {
  return {
    ...snapshot,
    percent: computeMigrationPercent(snapshot.processed, snapshot.total, snapshot.status),
    updatedAt: now.toISOString(),
  };
}

export function markMigrationJobRunning(
  snapshot: MigrationProgressSnapshot,
  now: Date = new Date(),
): MigrationProgressSnapshot {
  return touchSnapshot(
    {
      ...snapshot,
      status: 'running',
      error: null,
    },
    now,
  );
}

export function markMigrationKeyRunning(
  snapshot: MigrationProgressSnapshot,
  key: MigrationJobKey,
  now: Date = new Date(),
): MigrationProgressSnapshot {
  return touchSnapshot(
    {
      ...snapshot,
      status: 'running',
      currentKeyId: key.id,
      currentKeyName: key.name,
      keyStatuses: {
        ...snapshot.keyStatuses,
        [key.id]: 'running',
      },
    },
    now,
  );
}

export function applyMigrationKeyResult(
  snapshot: MigrationProgressSnapshot,
  result: MigrationKeyResult,
  now: Date = new Date(),
): MigrationProgressSnapshot {
  const alreadyRecorded = snapshot.results.some((entry) => entry.keyId === result.keyId);
  const results = alreadyRecorded
    ? snapshot.results.map((entry) => (entry.keyId === result.keyId ? result : entry))
    : [...snapshot.results, result];

  const migrated = results.filter((entry) => entry.success).length;
  const failed = results.filter((entry) => !entry.success).length;

  return touchSnapshot(
    {
      ...snapshot,
      status: 'running',
      processed: results.length,
      migrated,
      failed,
      currentKeyId: result.keyId,
      currentKeyName: result.keyName,
      results,
      keyStatuses: {
        ...snapshot.keyStatuses,
        [result.keyId]: result.success ? 'success' : 'failed',
      },
    },
    now,
  );
}

export function completeMigrationJob(
  snapshot: MigrationProgressSnapshot,
  result: MigrationResult,
  now: Date = new Date(),
): MigrationProgressSnapshot {
  const keyStatuses = { ...snapshot.keyStatuses };
  for (const entry of result.results) {
    keyStatuses[entry.keyId] = entry.success ? 'success' : 'failed';
  }

  const completed: MigrationProgressSnapshot = {
    ...snapshot,
    status: 'completed',
    processed: result.results.length,
    migrated: result.migrated,
    failed: result.failed,
    total: result.total,
    currentKeyId: null,
    currentKeyName: null,
    results: result.results,
    keyStatuses,
    error: null,
    completedAt: now.toISOString(),
  };

  return touchSnapshot(completed, now);
}

export function failMigrationJob(
  snapshot: MigrationProgressSnapshot,
  error: string,
  now: Date = new Date(),
): MigrationProgressSnapshot {
  const failed: MigrationProgressSnapshot = {
    ...snapshot,
    status: 'failed',
    currentKeyId: null,
    currentKeyName: null,
    error,
    completedAt: now.toISOString(),
  };

  return touchSnapshot(failed, now);
}

export function shouldMarkMigrationJobInterrupted(
  snapshot: MigrationProgressSnapshot,
  options: {
    hasActiveRunner: boolean;
    now?: Date;
    graceMs?: number;
  },
): boolean {
  if (isMigrationJobTerminal(snapshot.status) || options.hasActiveRunner) {
    return false;
  }

  const now = options.now ?? new Date();
  const graceMs = options.graceMs ?? MIGRATION_JOB_INTERRUPT_GRACE_MS;
  const updatedAt = Date.parse(snapshot.updatedAt);
  if (Number.isNaN(updatedAt)) {
    return true;
  }

  return now.getTime() - updatedAt >= graceMs;
}

export function pruneMigrationJobs(
  jobs: MigrationProgressSnapshot[],
  maxJobs = MAX_STORED_MIGRATION_JOBS,
): MigrationProgressSnapshot[] {
  const sorted = [...jobs].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
  const active = sorted.filter((job) => !isMigrationJobTerminal(job.status));
  const terminal = sorted.filter((job) => isMigrationJobTerminal(job.status));
  return [...active, ...terminal].slice(0, Math.max(maxJobs, active.length));
}

export function findActiveMigrationJob(
  jobs: MigrationProgressSnapshot[],
): MigrationProgressSnapshot | null {
  return jobs.find((job) => !isMigrationJobTerminal(job.status)) ?? null;
}

export function toMigrationResult(snapshot: MigrationProgressSnapshot): MigrationResult {
  return {
    migrated: snapshot.migrated,
    failed: snapshot.failed,
    total: snapshot.total,
    results: snapshot.results,
  };
}
