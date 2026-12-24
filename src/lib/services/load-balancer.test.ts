import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SERVER_BALANCER_POLICY,
  calculateBandwidthUsageRatio,
  isSafeAutoApplyRecommendation,
  planRebalanceRecommendations,
  rankServersByLowestBandwidthRatio,
  rankServersForAssignment,
  selectServersForDynamicKeyAssignment,
} from './load-balancer';

test('rankServersForAssignment prioritizes healthy servers with free capacity', () => {
  const ranked = rankServersForAssignment([
    {
      serverId: 'busy',
      serverName: 'Busy',
      activeKeyCount: 18,
      totalBandwidthBytes: 900,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 20,
    },
    {
      serverId: 'light',
      serverName: 'Light',
      activeKeyCount: 4,
      totalBandwidthBytes: 200,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 20,
    },
    {
      serverId: 'draining',
      serverName: 'Draining',
      activeKeyCount: 1,
      totalBandwidthBytes: 50,
      isActive: true,
      lifecycleMode: 'DRAINING',
      maxKeys: 20,
    },
  ]);

  assert.equal(ranked[0].serverId, 'light');
  assert.equal(ranked[0].isAssignable, true);
  assert.equal(ranked[2].serverId, 'draining');
  assert.equal(ranked[2].isAssignable, false);
});

test('planRebalanceRecommendations moves offline standalone keys to lighter servers', () => {
  const plan = planRebalanceRecommendations([
    {
      serverId: 'busy',
      serverName: 'Busy',
      activeKeyCount: 16,
      totalBandwidthBytes: 900,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 18,
      keys: [
        {
          id: 'k1',
          name: 'Dormant A',
          usedBytes: BigInt(5),
          lastUsedAt: new Date('2025-01-01T00:00:00.000Z'),
          activeSessionCount: 0,
          dynamicKeyId: null,
        },
        {
          id: 'k2',
          name: 'Dormant B',
          usedBytes: BigInt(8),
          lastUsedAt: new Date('2025-01-02T00:00:00.000Z'),
          activeSessionCount: 0,
          dynamicKeyId: null,
        },
        {
          id: 'k3',
          name: 'Attached Dynamic',
          usedBytes: BigInt(1),
          lastUsedAt: new Date('2025-01-03T00:00:00.000Z'),
          activeSessionCount: 0,
          dynamicKeyId: 'dak-1',
        },
      ],
    },
    {
      serverId: 'light',
      serverName: 'Light',
      activeKeyCount: 3,
      totalBandwidthBytes: 120,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 18,
      keys: [],
    },
    {
      serverId: 'maintenance',
      serverName: 'Maintenance',
      activeKeyCount: 2,
      totalBandwidthBytes: 40,
      isActive: true,
      lifecycleMode: 'MAINTENANCE',
      maxKeys: 18,
      keys: [],
    },
  ], { maxMoves: 2 });

  assert.equal(plan.summary.overloadedServers, 1);
  assert.equal(plan.recommendations.length, 1);
  assert.equal(plan.recommendations[0].sourceServerId, 'busy');
  assert.equal(plan.recommendations[0].targetServerId, 'light');
  assert.deepEqual(plan.recommendations[0].keyNames, ['Dormant A', 'Dormant B']);
});

test('isSafeAutoApplyRecommendation enforces same-country and move-size rules', () => {
  const recommendation = {
    sourceServerId: 'busy',
    sourceServerName: 'Busy',
    sourceServerCountryCode: 'SG',
    sourceLoadScore: 92,
    sourceCapacityPercent: 94,
    targetServerId: 'light',
    targetServerName: 'Light',
    targetServerCountryCode: 'SG',
    targetLoadScore: 48,
    targetCapacityPercent: 33,
    keyIds: ['key-1', 'key-2'],
    keyNames: ['Dormant A', 'Dormant B'],
    keyCount: 2,
    reason: 'Safe move',
    estimatedLoadDelta: 24,
  };

  assert.equal(
    isSafeAutoApplyRecommendation(recommendation, DEFAULT_SERVER_BALANCER_POLICY),
    true,
  );

  assert.equal(
    isSafeAutoApplyRecommendation(
      {
        ...recommendation,
        targetServerCountryCode: 'JP',
      },
      DEFAULT_SERVER_BALANCER_POLICY,
    ),
    false,
  );

  assert.equal(
    isSafeAutoApplyRecommendation(
      recommendation,
      {
        ...DEFAULT_SERVER_BALANCER_POLICY,
        autoApplySameCountryOnly: false,
        preferredCountryCodes: ['JP'],
        preferredCountryMode: 'ONLY',
      },
    ),
    false,
  );

  assert.equal(
    isSafeAutoApplyRecommendation(
      {
        ...recommendation,
        keyCount: 3,
      },
      DEFAULT_SERVER_BALANCER_POLICY,
    ),
    false,
  );
});

test('calculateBandwidthUsageRatio handles unlimited, zero, and capped servers', () => {
  assert.equal(calculateBandwidthUsageRatio(50, 100, 200), 0.5);
  assert.equal(calculateBandwidthUsageRatio(50, null, 200), 0.25);
  assert.equal(calculateBandwidthUsageRatio(10, 0, 200), Number.POSITIVE_INFINITY);
  assert.equal(calculateBandwidthUsageRatio(10, -5, 200), Number.POSITIVE_INFINITY);
});

test('rankServersByLowestBandwidthRatio prefers the lowest usage ratio and skips blocked servers', () => {
  const ranked = rankServersByLowestBandwidthRatio([
    {
      serverId: 'high-ratio',
      serverName: 'High Ratio',
      activeKeyCount: 4,
      totalBandwidthBytes: 80,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'ACTIVE',
    },
    {
      serverId: 'low-ratio',
      serverName: 'Low Ratio',
      activeKeyCount: 8,
      totalBandwidthBytes: 20,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'ACTIVE',
    },
    {
      serverId: 'unlimited',
      serverName: 'Unlimited',
      activeKeyCount: 2,
      totalBandwidthBytes: 10,
      bandwidthLimitBytes: null,
      isActive: true,
      lifecycleMode: 'ACTIVE',
    },
    {
      serverId: 'zero-limit',
      serverName: 'Zero Limit',
      activeKeyCount: 1,
      totalBandwidthBytes: 0,
      bandwidthLimitBytes: 0,
      isActive: true,
      lifecycleMode: 'ACTIVE',
    },
    {
      serverId: 'offline',
      serverName: 'Offline',
      activeKeyCount: 1,
      totalBandwidthBytes: 1,
      bandwidthLimitBytes: 100,
      isActive: false,
      lifecycleMode: 'ACTIVE',
    },
    {
      serverId: 'draining',
      serverName: 'Draining',
      activeKeyCount: 1,
      totalBandwidthBytes: 1,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'DRAINING',
    },
    {
      serverId: 'maintenance',
      serverName: 'Maintenance',
      activeKeyCount: 1,
      totalBandwidthBytes: 1,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'MAINTENANCE',
    },
  ]);

  assert.equal(ranked[0].serverId, 'unlimited');
  assert.equal(ranked[1].serverId, 'low-ratio');
  assert.equal(ranked[2].serverId, 'high-ratio');
  assert.equal(ranked.find((server) => server.serverId === 'zero-limit')?.isAssignable, false);
  assert.equal(ranked.find((server) => server.serverId === 'offline')?.isAssignable, false);
  assert.equal(ranked.find((server) => server.serverId === 'draining')?.isAssignable, false);
  assert.equal(ranked.find((server) => server.serverId === 'maintenance')?.isAssignable, false);
});

test('rankServersByLowestBandwidthRatio ranks unlimited servers by relative usage', () => {
  const ranked = rankServersByLowestBandwidthRatio([
    {
      serverId: 'busy-unlimited',
      serverName: 'Busy Unlimited',
      activeKeyCount: 3,
      totalBandwidthBytes: 400,
      bandwidthLimitBytes: null,
      isActive: true,
      lifecycleMode: 'ACTIVE',
    },
    {
      serverId: 'quiet-unlimited',
      serverName: 'Quiet Unlimited',
      activeKeyCount: 3,
      totalBandwidthBytes: 50,
      bandwidthLimitBytes: null,
      isActive: true,
      lifecycleMode: 'ACTIVE',
    },
  ]);

  assert.equal(ranked[0].serverId, 'quiet-unlimited');
  assert.equal(ranked[1].serverId, 'busy-unlimited');
});

test('selectServersForDynamicKeyAssignment uses the configured algorithm and preferred servers', () => {
  const servers = [
    {
      serverId: 'weighted-winner',
      serverName: 'Weighted Winner',
      activeKeyCount: 1,
      totalBandwidthBytes: 90,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 20,
    },
    {
      serverId: 'ratio-winner',
      serverName: 'Ratio Winner',
      activeKeyCount: 12,
      totalBandwidthBytes: 10,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 20,
    },
    {
      serverId: 'preferred-busy',
      serverName: 'Preferred Busy',
      activeKeyCount: 10,
      totalBandwidthBytes: 70,
      bandwidthLimitBytes: 100,
      isActive: true,
      lifecycleMode: 'ACTIVE',
      maxKeys: 20,
    },
  ];

  const weighted = selectServersForDynamicKeyAssignment(servers, {
    assignmentAlgorithm: 'WEIGHTED',
    count: 1,
  });
  const bandwidth = selectServersForDynamicKeyAssignment(servers, {
    assignmentAlgorithm: 'LOWEST_BANDWIDTH_RATIO',
    count: 1,
  });
  const preferred = selectServersForDynamicKeyAssignment(servers, {
    assignmentAlgorithm: 'LOWEST_BANDWIDTH_RATIO',
    preferredServerIds: ['preferred-busy', 'ratio-winner'],
    count: 1,
  });

  assert.equal(weighted[0].serverId, 'weighted-winner');
  assert.equal(bandwidth[0].serverId, 'ratio-winner');
  assert.equal(preferred[0].serverId, 'ratio-winner');
});

test('weighted ranking stays the default assignment algorithm', () => {
  assert.equal(DEFAULT_SERVER_BALANCER_POLICY.assignmentAlgorithm, 'WEIGHTED');
});
