/**
 * Server Migration Service
 *
 * Migrates access keys from one Outline server to another.
 * For each key:
 *   1. Create a new key on the target Outline server
 *   2. Copy data limit (if set)
 *   3. Update the DB record (serverId, outlineKeyId, accessUrl, etc.)
 *   4. Delete the old key from the source Outline server
 *
 * Supports single-key and bulk migration with per-key error handling
 * so that one failure doesn't abort the entire batch.
 */

import { db } from '@/lib/db';
import { createOutlineClient } from '@/lib/outline-api';
import { decorateOutlineAccessUrl } from '@/lib/outline-access-url';
import { logger } from '@/lib/logger';
import { canAssignKeysToServer } from '@/lib/services/server-lifecycle';

// ────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────

export interface MigrationKeyResult {
  keyId: string;
  keyName: string;
  success: boolean;
  error?: string;
  /** Outline key ID on the new server (set on success) */
  newOutlineKeyId?: string;
}

export interface MigrationResult {
  migrated: number;
  failed: number;
  total: number;
  results: MigrationKeyResult[];
}

export interface MigrationTargetKey {
  id: string;
  name: string;
}

export interface MigrationLiveProgress {
  total: number;
  processed: number;
  migrated: number;
  failed: number;
  currentKeyId: string | null;
  currentKeyName: string | null;
  lastResult: MigrationKeyResult | null;
  results: MigrationKeyResult[];
}

export interface MigrateKeysOptions {
  onKeyStart?: (key: MigrationTargetKey) => void | Promise<void>;
  onProgress?: (progress: MigrationLiveProgress) => void | Promise<void>;
}

export interface MigrationPreview {
  sourceServer: {
    id: string;
    name: string;
    location: string | null;
  };
  targetServer: {
    id: string;
    name: string;
    location: string | null;
  };
  keys: {
    id: string;
    name: string;
    outlineKeyId: string;
    status: string;
    usedBytes: string;
    dataLimitBytes: string | null;
    dynamicKeyId: string | null;
    dynamicKeyName: string | null;
  }[];
  totalKeys: number;
}

export interface ReplaceAccessKeyServerResult {
  updatedKey: {
    id: string;
    name: string;
    telegramId: string | null;
    serverChangeCount: number;
    serverChangeLimit: number;
    user: {
      telegramChatId: string | null;
    } | null;
  } | null;
  sourceServer: {
    id: string;
    name: string;
  };
  targetServer: {
    id: string;
    name: string;
  };
}

// ────────────────────────────────────────────────
// Preview — show what will be migrated
// ────────────────────────────────────────────────

/**
 * Build a preview of the keys that will be migrated.
 * If `keyIds` is empty/undefined, all active keys on the source server are included.
 */
export async function getMigrationPreview(
  sourceServerId: string,
  targetServerId: string,
  keyIds?: string[],
): Promise<MigrationPreview> {
  const [sourceServer, targetServer] = await Promise.all([
    db.server.findUnique({ where: { id: sourceServerId } }),
    db.server.findUnique({ where: { id: targetServerId } }),
  ]);

  if (!sourceServer) throw new Error('Source server not found');
  if (!targetServer) throw new Error('Target server not found');

  const where: Record<string, unknown> = {
    serverId: sourceServerId,
    status: { in: ['ACTIVE', 'PENDING'] },
  };

  if (keyIds && keyIds.length > 0) {
    where.id = { in: keyIds };
  }

  const keys = await db.accessKey.findMany({
    where,
    include: {
      dynamicKey: { select: { id: true, name: true } },
    },
    orderBy: { name: 'asc' },
  });

  return {
    sourceServer: {
      id: sourceServer.id,
      name: sourceServer.name,
      location: sourceServer.location,
    },
    targetServer: {
      id: targetServer.id,
      name: targetServer.name,
      location: targetServer.location,
    },
    keys: keys.map((k) => ({
      id: k.id,
      name: k.name,
      outlineKeyId: k.outlineKeyId,
      status: k.status,
      usedBytes: k.usedBytes.toString(),
      dataLimitBytes: k.dataLimitBytes?.toString() ?? null,
      dynamicKeyId: k.dynamicKey?.id ?? null,
      dynamicKeyName: k.dynamicKey?.name ?? null,
    })),
    totalKeys: keys.length,
  };
}

// ────────────────────────────────────────────────
// Migrate a single key
// ────────────────────────────────────────────────

async function migrateSingleKey(
  keyId: string,
  targetServerId: string,
  deleteFromSource: boolean,
): Promise<MigrationKeyResult> {
  // 1. Fetch the key with its current server
  const key = await db.accessKey.findUnique({
    where: { id: keyId },
    include: { server: true },
  });

  if (!key) {
    return { keyId, keyName: 'Unknown', success: false, error: 'Key not found' };
  }

  const targetServer = await db.server.findUnique({
    where: { id: targetServerId },
  });

  if (!targetServer) {
    return { keyId, keyName: key.name, success: false, error: 'Target server not found' };
  }

  if (key.serverId === targetServerId) {
    return { keyId, keyName: key.name, success: false, error: 'Key is already on the target server' };
  }

  const sourceClient = createOutlineClient(key.server.apiUrl, key.server.apiCertSha256);
  const targetClient = createOutlineClient(targetServer.apiUrl, targetServer.apiCertSha256);

  try {
    // 2. Create key on target server
    const newOutlineKey = await targetClient.createAccessKey({
      name: key.name,
      method: key.method || 'chacha20-ietf-poly1305',
    });

    // 3. Copy data limit if set
    if (key.dataLimitBytes) {
      try {
        await targetClient.setAccessKeyDataLimit(
          newOutlineKey.id,
          Number(key.dataLimitBytes),
        );
      } catch {
        // Non-critical — bandwidth alerts will enforce the limit
        logger.warn(`Could not set data limit on new key ${newOutlineKey.id}`);
      }
    }

    // 4. Update DB record to point to the new server
    await db.accessKey.update({
      where: { id: keyId },
      data: {
        serverId: targetServerId,
        outlineKeyId: newOutlineKey.id,
        accessUrl: decorateOutlineAccessUrl(newOutlineKey.accessUrl, key.name),
        password: newOutlineKey.password,
        port: newOutlineKey.port,
        method: newOutlineKey.method,
        // Reset usage tracking for the new server context
        usageOffset: -key.usedBytes, // Preserve cumulative count across server replacement
      },
    });

    // 5. Delete old key from source server (if requested)
    if (deleteFromSource) {
      try {
        await sourceClient.deleteAccessKey(key.outlineKeyId);
      } catch {
        logger.warn(
          `Could not delete old key ${key.outlineKeyId} from source server "${key.server.name}"`,
        );
      }
    }

    logger.info(
      `✅ Migrated key "${key.name}" from "${key.server.name}" → "${targetServer.name}" ` +
        `(old: ${key.outlineKeyId} → new: ${newOutlineKey.id})`,
    );

    return {
      keyId,
      keyName: key.name,
      success: true,
      newOutlineKeyId: newOutlineKey.id,
    };
  } catch (error) {
    const msg = (error as Error).message;
    logger.error(`Migration failed for key "${key.name}": ${msg}`);
    return { keyId, keyName: key.name, success: false, error: msg };
  }
}

export async function replaceAccessKeyServer(
  keyId: string,
  targetServerId: string,
): Promise<ReplaceAccessKeyServerResult> {
  const key = await db.accessKey.findUnique({
    where: { id: keyId },
    include: {
      server: true,
      user: {
        select: {
          id: true,
          email: true,
          telegramChatId: true,
        },
      },
    },
  });

  if (!key) {
    throw new Error('Access key not found');
  }

  if (key.serverId === targetServerId) {
    throw new Error('This key is already on the selected server.');
  }

  if (key.serverChangeCount >= key.serverChangeLimit) {
    throw new Error('This key has reached its server-change limit. Please create a new key or contact admin.');
  }

  if (!['ACTIVE', 'PENDING'].includes(key.status)) {
    throw new Error('Only active or pending keys can be moved to another server.');
  }

  const targetServer = await db.server.findUnique({
    where: { id: targetServerId },
  });

  if (!targetServer) {
    throw new Error('Target server not found');
  }

  const assignmentCheck = canAssignKeysToServer(targetServer, {
    allowDraining: true,
  });
  if (!assignmentCheck.allowed) {
    throw new Error(assignmentCheck.reason);
  }

  const sourceClient = createOutlineClient(key.server.apiUrl, key.server.apiCertSha256);
  const targetClient = createOutlineClient(targetServer.apiUrl, targetServer.apiCertSha256);

  let newOutlineKey:
    | {
        id: string;
        accessUrl: string;
        password?: string | null;
        port?: number | null;
        method?: string | null;
      }
    | null = null;

  try {
    newOutlineKey = await targetClient.createAccessKey({
      name: key.name,
      method: key.method || 'chacha20-ietf-poly1305',
    });

    if (key.dataLimitBytes) {
      try {
        await targetClient.setAccessKeyDataLimit(newOutlineKey.id, Number(key.dataLimitBytes));
      } catch (error) {
        logger.warn(
          `Failed to copy data limit for access key ${key.id} to server ${targetServer.id}: ${
            (error as Error).message
          }`,
        );
      }
    } else {
      try {
        await targetClient.removeAccessKeyDataLimit(newOutlineKey.id);
      } catch {
        // Unlimited is already the default Outline state.
      }
    }

    await db.connectionSession.updateMany({
      where: {
        accessKeyId: key.id,
        isActive: true,
      },
      data: {
        isActive: false,
        endedAt: new Date(),
        endedReason: 'SERVER_REPLACED',
      },
    });

    await db.accessKey.update({
      where: { id: key.id },
      data: {
        serverId: targetServer.id,
        outlineKeyId: newOutlineKey.id,
        accessUrl: decorateOutlineAccessUrl(newOutlineKey.accessUrl, key.name),
        password: newOutlineKey.password ?? null,
        port: newOutlineKey.port ?? null,
        method: newOutlineKey.method ?? key.method,
        usageOffset: -key.usedBytes,
        serverChangeCount: { increment: 1 },
        lastServerChangeAt: new Date(),
        status: key.status === 'DISABLED' ? 'ACTIVE' : key.status,
        disabledAt: null,
        disabledOutlineKeyId: null,
      },
    });

    try {
      await sourceClient.deleteAccessKey(key.outlineKeyId);
    } catch (error) {
      logger.error(
        `Failed to delete old Outline key after server replacement — requires manual cleanup: ` +
          `keyId=${key.outlineKeyId} ` +
          `sourceServerId=${key.serverId} ` +
          `sourceServerName="${key.server.name}" ` +
          `error=${(error as Error).message}`,
      );
    }

    const updatedKey = await db.accessKey.findUnique({
      where: { id: key.id },
      include: {
        server: true,
        user: {
          select: {
            id: true,
            email: true,
            telegramChatId: true,
          },
        },
      },
    });

    return {
      updatedKey,
      sourceServer: {
        id: key.serverId,
        name: key.server.name,
      },
      targetServer: {
        id: targetServer.id,
        name: targetServer.name,
      },
    };
  } catch (error) {
    if (newOutlineKey?.id) {
      try {
        await targetClient.deleteAccessKey(newOutlineKey.id);
      } catch {
        // Ignore cleanup failure here; the new key is not referenced in DB.
      }
    }

    throw error;
  }
}

// ────────────────────────────────────────────────
// Bulk migration
// ────────────────────────────────────────────────

/**
 * Resolve the keys that a bulk migration should process.
 * Empty `keyIds` means every ACTIVE/PENDING key on the source server.
 */
export async function resolveMigrationTargetKeys(
  sourceServerId: string,
  keyIds: string[],
): Promise<MigrationTargetKey[]> {
  if (keyIds.length === 0) {
    const keys = await db.accessKey.findMany({
      where: {
        serverId: sourceServerId,
        status: { in: ['ACTIVE', 'PENDING'] },
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return keys.map((key) => ({ id: key.id, name: key.name }));
  }

  const found = await db.accessKey.findMany({
    where: { id: { in: keyIds } },
    select: { id: true, name: true },
  });
  const nameById = new Map(found.map((key) => [key.id, key.name]));

  return keyIds.map((id) => ({
    id,
    name: nameById.get(id) ?? 'Unknown',
  }));
}

/**
 * Run a sequential per-key migration and emit progress after every key.
 * A single key failure is recorded and the rest of the batch continues.
 */
export async function runSequentialKeyMigration(
  keys: MigrationTargetKey[],
  migrateOne: (key: MigrationTargetKey) => Promise<MigrationKeyResult>,
  options: MigrateKeysOptions = {},
): Promise<MigrationResult> {
  const result: MigrationResult = {
    migrated: 0,
    failed: 0,
    total: keys.length,
    results: [],
  };

  const emitProgress = async (current: MigrationTargetKey | null, lastResult: MigrationKeyResult | null) => {
    if (!options.onProgress) return;
    await options.onProgress({
      total: result.total,
      processed: result.results.length,
      migrated: result.migrated,
      failed: result.failed,
      currentKeyId: current?.id ?? null,
      currentKeyName: current?.name ?? null,
      lastResult,
      results: [...result.results],
    });
  };

  await emitProgress(null, null);

  for (const key of keys) {
    if (options.onKeyStart) {
      await options.onKeyStart(key);
    }

    let keyResult: MigrationKeyResult;
    try {
      keyResult = await migrateOne(key);
    } catch (error) {
      keyResult = {
        keyId: key.id,
        keyName: key.name,
        success: false,
        error: error instanceof Error ? error.message : 'Migration failed',
      };
    }

    result.results.push(keyResult);
    if (keyResult.success) {
      result.migrated++;
    } else {
      result.failed++;
    }

    await emitProgress(key, keyResult);
  }

  return result;
}

/**
 * Migrate multiple keys from one server to another.
 *
 * @param sourceServerId  - The server to move keys FROM
 * @param targetServerId  - The server to move keys TO
 * @param keyIds          - Specific key IDs to migrate (empty = all active keys on source)
 * @param deleteFromSource - Whether to delete the old key from the source Outline server
 */
export async function migrateKeys(
  sourceServerId: string,
  targetServerId: string,
  keyIds: string[],
  deleteFromSource: boolean = true,
  options: MigrateKeysOptions = {},
): Promise<MigrationResult> {
  const keys = await resolveMigrationTargetKeys(sourceServerId, keyIds);

  const result = await runSequentialKeyMigration(
    keys,
    (key) => migrateSingleKey(key.id, targetServerId, deleteFromSource),
    options,
  );

  logger.info(
    `🔄 Migration complete: ${result.migrated}/${result.total} migrated, ${result.failed} failed`,
  );

  return result;
}
