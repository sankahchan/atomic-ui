import assert from 'node:assert/strict';
import test from 'node:test';

import { runSequentialKeyMigration } from './server-migration';
import {
  executeMigrationJob,
  getMigrationJob,
  resetMigrationJobRuntimeForTests,
  startMigrationJob,
} from './server-migration-jobs';
import {
  applyMigrationKeyResult,
  completeMigrationJob,
  computeMigrationPercent,
  createMigrationJobSnapshot,
  failMigrationJob,
  markMigrationKeyRunning,
  shouldMarkMigrationJobInterrupted,
} from './server-migration-progress';

test('computeMigrationPercent stays below 100 until the job finishes', () => {
  assert.equal(computeMigrationPercent(0, 4, 'running'), 0);
  assert.equal(computeMigrationPercent(1, 4, 'running'), 25);
  assert.equal(computeMigrationPercent(4, 4, 'running'), 99);
  assert.equal(computeMigrationPercent(4, 4, 'completed'), 100);
  assert.equal(computeMigrationPercent(0, 0, 'completed'), 100);
  assert.equal(computeMigrationPercent(0, 0, 'queued'), 0);
});

test('progress snapshots record live per-key status and partial failures', () => {
  let snapshot = createMigrationJobSnapshot({
    jobId: 'job-1',
    sourceServerId: 'src',
    targetServerId: 'dst',
    deleteFromSource: true,
    keys: [
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
    ],
    now: new Date('2026-12-24T00:00:00.000Z'),
  });

  snapshot = markMigrationKeyRunning(snapshot, { id: 'a', name: 'Alpha' });
  assert.equal(snapshot.keyStatuses.a, 'running');
  assert.equal(snapshot.currentKeyName, 'Alpha');
  assert.equal(snapshot.percent, 0);

  snapshot = applyMigrationKeyResult(snapshot, {
    keyId: 'a',
    keyName: 'Alpha',
    success: true,
    newOutlineKeyId: 'new-a',
  });
  snapshot = applyMigrationKeyResult(snapshot, {
    keyId: 'b',
    keyName: 'Beta',
    success: false,
    error: 'target timeout',
  });

  assert.equal(snapshot.processed, 2);
  assert.equal(snapshot.migrated, 1);
  assert.equal(snapshot.failed, 1);
  assert.equal(snapshot.keyStatuses.a, 'success');
  assert.equal(snapshot.keyStatuses.b, 'failed');
  assert.equal(snapshot.percent, 99);

  snapshot = completeMigrationJob(snapshot, {
    migrated: 1,
    failed: 1,
    total: 2,
    results: snapshot.results,
  });
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.percent, 100);
  assert.equal(snapshot.currentKeyId, null);
});

test('interrupted running jobs are detected after the grace window', () => {
  const snapshot = createMigrationJobSnapshot({
    jobId: 'job-stale',
    sourceServerId: 'src',
    targetServerId: 'dst',
    deleteFromSource: false,
    keys: [{ id: 'a', name: 'Alpha' }],
    now: new Date('2026-12-24T00:00:00.000Z'),
  });
  snapshot.status = 'running';
  snapshot.updatedAt = '2026-12-24T00:00:00.000Z';

  assert.equal(
    shouldMarkMigrationJobInterrupted(snapshot, {
      hasActiveRunner: true,
      now: new Date('2026-12-24T00:01:00.000Z'),
    }),
    false,
  );
  assert.equal(
    shouldMarkMigrationJobInterrupted(snapshot, {
      hasActiveRunner: false,
      now: new Date('2026-12-24T00:00:10.000Z'),
    }),
    false,
  );
  assert.equal(
    shouldMarkMigrationJobInterrupted(snapshot, {
      hasActiveRunner: false,
      now: new Date('2026-12-24T00:00:21.000Z'),
    }),
    true,
  );
});

test('runSequentialKeyMigration continues after a key failure or throw', async () => {
  const progressEvents: Array<{ processed: number; failed: number; currentKeyId: string | null }> = [];

  const result = await runSequentialKeyMigration(
    [
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
      { id: 'c', name: 'Gamma' },
    ],
    async (key) => {
      if (key.id === 'b') {
        return { keyId: key.id, keyName: key.name, success: false, error: 'outline rejected' };
      }
      if (key.id === 'c') {
        throw new Error('socket hang up');
      }
      return { keyId: key.id, keyName: key.name, success: true, newOutlineKeyId: 'new-a' };
    },
    {
      onProgress: (progress) => {
        progressEvents.push({
          processed: progress.processed,
          failed: progress.failed,
          currentKeyId: progress.currentKeyId,
        });
      },
    },
  );

  assert.equal(result.total, 3);
  assert.equal(result.migrated, 1);
  assert.equal(result.failed, 2);
  assert.equal(result.results[1]?.error, 'outline rejected');
  assert.equal(result.results[2]?.error, 'socket hang up');
  assert.deepEqual(
    progressEvents.map((event) => event.processed),
    [0, 1, 2, 3],
  );
  assert.equal(progressEvents.at(-1)?.failed, 2);
});

test('background migration jobs persist live progress and reject a second start', async () => {
  const started: string[] = [];
  let releaseFirstKey: (() => void) | undefined;
  const firstKeyGate = new Promise<void>((resolve) => {
    releaseFirstKey = resolve;
  });

  resetMigrationJobRuntimeForTests({
    resolveKeys: async () => [
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
    ],
    scheduler: () => {
      // Keep the job queued until the test starts it explicitly.
    },
    migrateKeys: async (_source, _target, _keyIds, _deleteFromSource, options) => {
      await options?.onKeyStart?.({ id: 'a', name: 'Alpha' });
      started.push('a');
      await firstKeyGate;
      await options?.onProgress?.({
        total: 2,
        processed: 1,
        migrated: 1,
        failed: 0,
        currentKeyId: 'a',
        currentKeyName: 'Alpha',
        lastResult: { keyId: 'a', keyName: 'Alpha', success: true, newOutlineKeyId: 'new-a' },
        results: [{ keyId: 'a', keyName: 'Alpha', success: true, newOutlineKeyId: 'new-a' }],
      });

      await options?.onKeyStart?.({ id: 'b', name: 'Beta' });
      started.push('b');
      await options?.onProgress?.({
        total: 2,
        processed: 2,
        migrated: 1,
        failed: 1,
        currentKeyId: 'b',
        currentKeyName: 'Beta',
        lastResult: { keyId: 'b', keyName: 'Beta', success: false, error: 'disk full' },
        results: [
          { keyId: 'a', keyName: 'Alpha', success: true, newOutlineKeyId: 'new-a' },
          { keyId: 'b', keyName: 'Beta', success: false, error: 'disk full' },
        ],
      });

      return {
        migrated: 1,
        failed: 1,
        total: 2,
        results: [
          { keyId: 'a', keyName: 'Alpha', success: true, newOutlineKeyId: 'new-a' },
          { keyId: 'b', keyName: 'Beta', success: false, error: 'disk full' },
        ],
      };
    },
  });

  const queued = await startMigrationJob({
    sourceServerId: 'src',
    targetServerId: 'dst',
    keyIds: ['a', 'b'],
    deleteFromSource: true,
    createdByUserId: 'admin-1',
  });

  assert.equal(queued.status, 'queued');
  assert.equal(queued.total, 2);
  assert.equal(queued.percent, 0);

  await assert.rejects(
    () =>
      startMigrationJob({
        sourceServerId: 'src',
        targetServerId: 'dst',
        keyIds: ['a'],
        deleteFromSource: true,
      }),
    /already running/,
  );

  const runPromise = executeMigrationJob(queued.jobId);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const mid = await getMigrationJob(queued.jobId);
  assert.equal(mid?.status, 'running');
  assert.equal(mid?.currentKeyId, 'a');
  assert.equal(mid?.keyStatuses.a, 'running');
  assert.equal(mid?.processed, 0);

  releaseFirstKey?.();
  const finished = await runPromise;
  assert.equal(finished.status, 'completed');
  assert.equal(finished.migrated, 1);
  assert.equal(finished.failed, 1);
  assert.equal(finished.percent, 100);
  assert.equal(finished.results[1]?.error, 'disk full');
  assert.deepEqual(started, ['a', 'b']);
});

test('failMigrationJob keeps partial results for the summary view', () => {
  let snapshot = createMigrationJobSnapshot({
    jobId: 'job-fail',
    sourceServerId: 'src',
    targetServerId: 'dst',
    deleteFromSource: true,
    keys: [
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
    ],
  });
  snapshot = applyMigrationKeyResult(snapshot, {
    keyId: 'a',
    keyName: 'Alpha',
    success: true,
    newOutlineKeyId: 'new-a',
  });
  snapshot = failMigrationJob(snapshot, 'process interrupted');

  assert.equal(snapshot.status, 'failed');
  assert.equal(snapshot.migrated, 1);
  assert.equal(snapshot.results.length, 1);
  assert.equal(snapshot.error, 'process interrupted');
  assert.equal(snapshot.percent, 50);
});
