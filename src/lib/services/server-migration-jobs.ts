/**
 * Background bulk-migration jobs with persisted progress snapshots.
 *
 * The dashboard starts a job, then polls a short tRPC query. That keeps
 * each HTTP request well under nginx's 60s proxy timeout and avoids SSE
 * buffering issues on low-memory VPS hosts. Snapshots live in Settings so
 * SQLite and Postgres deployments can both recover progress after a refresh.
 */

import { randomUUID } from 'node:crypto';

import { after } from 'next/server';

import { db } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  migrateKeys,
  resolveMigrationTargetKeys,
  type MigrationResult,
} from '@/lib/services/server-migration';
import {
  applyMigrationKeyResult,
  completeMigrationJob,
  createMigrationJobSnapshot,
  failMigrationJob,
  findActiveMigrationJob,
  isMigrationJobTerminal,
  markMigrationJobRunning,
  markMigrationKeyRunning,
  pruneMigrationJobs,
  shouldMarkMigrationJobInterrupted,
  type MigrationProgressSnapshot,
} from '@/lib/services/server-migration-progress';

export const MIGRATION_JOBS_SETTING_KEY = 'ops_server_migration_jobs_v1';

export type MigrationJobStore = {
  load: () => Promise<MigrationProgressSnapshot[]>;
  save: (jobs: MigrationProgressSnapshot[]) => Promise<void>;
};

type MigrationJobScheduler = (task: () => void) => void;

const memoryJobs = new Map<string, MigrationProgressSnapshot>();
const activeRunners = new Set<string>();

let jobStore: MigrationJobStore = createSettingsMigrationJobStore();
let scheduleJob: MigrationJobScheduler = scheduleMigrationJobTask;
let migrateKeysImpl = migrateKeys;
let resolveKeysImpl = resolveMigrationTargetKeys;

function isSnapshot(value: unknown): value is MigrationProgressSnapshot {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.jobId === 'string' && typeof record.status === 'string';
}

export function createSettingsMigrationJobStore(): MigrationJobStore {
  return {
    async load() {
      const setting = await db.settings.findUnique({
        where: { key: MIGRATION_JOBS_SETTING_KEY },
        select: { value: true },
      });
      if (!setting?.value) return [];

      try {
        const parsed = JSON.parse(setting.value) as unknown;
        return Array.isArray(parsed) ? parsed.filter(isSnapshot) : [];
      } catch {
        return [];
      }
    },
    async save(jobs) {
      await db.settings.upsert({
        where: { key: MIGRATION_JOBS_SETTING_KEY },
        update: { value: JSON.stringify(jobs) },
        create: {
          key: MIGRATION_JOBS_SETTING_KEY,
          value: JSON.stringify(jobs),
        },
      });
    },
  };
}

export function createMemoryMigrationJobStore(
  initial: MigrationProgressSnapshot[] = [],
): MigrationJobStore {
  let jobs = [...initial];
  return {
    async load() {
      return jobs.map((job) => ({ ...job, results: [...job.results], keyStatuses: { ...job.keyStatuses } }));
    },
    async save(next) {
      jobs = next.map((job) => ({ ...job, results: [...job.results], keyStatuses: { ...job.keyStatuses } }));
    },
  };
}

function scheduleMigrationJobTask(task: () => void) {
  const run = () => {
    try {
      task();
    } catch (error) {
      logger.error('Failed to start migration job runner', error);
    }
  };

  try {
    after(run);
  } catch {
    setImmediate(run);
  }
}

async function persistJobs(jobs: MigrationProgressSnapshot[]) {
  const pruned = pruneMigrationJobs(jobs);
  memoryJobs.clear();
  for (const job of pruned) {
    memoryJobs.set(job.jobId, job);
  }
  await jobStore.save(pruned);
  return pruned;
}

async function loadJobs(): Promise<MigrationProgressSnapshot[]> {
  const stored = await jobStore.load();
  const merged = new Map<string, MigrationProgressSnapshot>();
  for (const job of stored) {
    merged.set(job.jobId, job);
  }
  for (const job of memoryJobs.values()) {
    const existing = merged.get(job.jobId);
    if (!existing || Date.parse(job.updatedAt) >= Date.parse(existing.updatedAt)) {
      merged.set(job.jobId, job);
    }
  }
  return pruneMigrationJobs([...merged.values()]);
}

async function writeJob(snapshot: MigrationProgressSnapshot) {
  const jobs = await loadJobs();
  const next = jobs.filter((job) => job.jobId !== snapshot.jobId);
  next.unshift(snapshot);
  await persistJobs(next);
  return snapshot;
}

async function readJob(jobId: string): Promise<MigrationProgressSnapshot | null> {
  const cached = memoryJobs.get(jobId);
  if (cached) return cached;
  const jobs = await loadJobs();
  return jobs.find((job) => job.jobId === jobId) ?? null;
}

async function reconcileInterruptedJob(
  snapshot: MigrationProgressSnapshot,
): Promise<MigrationProgressSnapshot> {
  if (
    !shouldMarkMigrationJobInterrupted(snapshot, {
      hasActiveRunner: activeRunners.has(snapshot.jobId),
    })
  ) {
    return snapshot;
  }

  const interrupted = failMigrationJob(
    snapshot,
    'Migration was interrupted before it finished. Review the keys and run it again if needed.',
  );
  await writeJob(interrupted);
  logger.warn(`Marked interrupted migration job ${snapshot.jobId} as failed`);
  return interrupted;
}

export async function executeMigrationJob(jobId: string): Promise<MigrationProgressSnapshot> {
  const existing = await readJob(jobId);
  if (!existing) {
    throw new Error('Migration job not found');
  }
  if (isMigrationJobTerminal(existing.status)) {
    return existing;
  }
  if (activeRunners.has(jobId)) {
    return existing;
  }

  activeRunners.add(jobId);
  let snapshot = markMigrationJobRunning(existing);
  await writeJob(snapshot);

  try {
    const result: MigrationResult = await migrateKeysImpl(
      snapshot.sourceServerId,
      snapshot.targetServerId,
      snapshot.keyIds,
      snapshot.deleteFromSource,
      {
        onKeyStart: async (key) => {
          snapshot = markMigrationKeyRunning(snapshot, key);
          await writeJob(snapshot);
        },
        onProgress: async (progress) => {
          if (!progress.lastResult) return;
          snapshot = applyMigrationKeyResult(snapshot, progress.lastResult);
          await writeJob(snapshot);
        },
      },
    );

    snapshot = completeMigrationJob(snapshot, result);
    await writeJob(snapshot);
    return snapshot;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Migration failed';
    snapshot = failMigrationJob(snapshot, message);
    await writeJob(snapshot);
    logger.error(`Migration job ${jobId} failed: ${message}`);
    return snapshot;
  } finally {
    activeRunners.delete(jobId);
  }
}

export async function startMigrationJob(input: {
  sourceServerId: string;
  targetServerId: string;
  keyIds: string[];
  deleteFromSource: boolean;
  createdByUserId?: string | null;
}): Promise<MigrationProgressSnapshot> {
  const jobs = await loadJobs();
  const active = findActiveMigrationJob(jobs);
  if (active) {
    const reconciled = await reconcileInterruptedJob(active);
    if (!isMigrationJobTerminal(reconciled.status)) {
      throw new Error('A key migration is already running. Wait for it to finish before starting another.');
    }
  }

  const keys = await resolveKeysImpl(input.sourceServerId, input.keyIds);
  const snapshot = createMigrationJobSnapshot({
    jobId: randomUUID(),
    sourceServerId: input.sourceServerId,
    targetServerId: input.targetServerId,
    deleteFromSource: input.deleteFromSource,
    keys,
    createdByUserId: input.createdByUserId ?? null,
  });

  await writeJob(snapshot);

  scheduleJob(() => {
    void executeMigrationJob(snapshot.jobId);
  });

  return snapshot;
}

export async function getMigrationJob(jobId: string): Promise<MigrationProgressSnapshot | null> {
  const snapshot = await readJob(jobId);
  if (!snapshot) return null;
  return reconcileInterruptedJob(snapshot);
}

export async function getActiveMigrationJob(): Promise<MigrationProgressSnapshot | null> {
  const jobs = await loadJobs();
  const active = findActiveMigrationJob(jobs);
  if (!active) return null;
  const reconciled = await reconcileInterruptedJob(active);
  return isMigrationJobTerminal(reconciled.status) ? null : reconciled;
}

export function resetMigrationJobRuntimeForTests(options?: {
  store?: MigrationJobStore;
  scheduler?: MigrationJobScheduler;
  migrateKeys?: typeof migrateKeys;
  resolveKeys?: typeof resolveMigrationTargetKeys;
}) {
  memoryJobs.clear();
  activeRunners.clear();
  jobStore = options?.store ?? createMemoryMigrationJobStore();
  scheduleJob = options?.scheduler ?? ((task) => task());
  migrateKeysImpl = options?.migrateKeys ?? migrateKeys;
  resolveKeysImpl = options?.resolveKeys ?? (async (_source, keyIds) =>
    keyIds.map((id) => ({ id, name: id })));
}
