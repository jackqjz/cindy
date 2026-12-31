import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostSubscriptionFastPolicies } from './codex-runtime.ts';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';

test('Host shared subscription fast policy clears suppression when Fast is enabled on a cold session', async t => {
  const ownerId = 'owner-fast-shared';
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-fast-shared-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(root, 'app-data'));
  const catalog = structuredClone(BUNDLED_CATALOG);
  const openai = catalog.providers.find(p => p.id === 'openai')!;
  openai.auth = { method: 'oauth', native: 'codex' };
  setActiveCatalog(catalog);

  const row = {
    id: 'codex-cold',
    status: 'active',
    agentKind: 'codex',
    model: 'gpt-6.3-astra',
    providerId: 'openai',
    agentDeviceId: null,
    remoteHostId: null,
    effort: null,
    fastMode: false as boolean | 'ultrafast',
    scheduledModelBaseline: null,
    baseline: null,
  };
  const database = {
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [row],
          }),
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            Object.assign(row, patch);
          },
        }),
      }),
    },
    dispose: async () => {},
  };
  setCurrentDbClient(database as never, ownerId);
  t.after(async () => {
    setActiveCatalog(BUNDLED_CATALOG);
    clearCurrentDbClient();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });

  const sharedPolicies = createHostSubscriptionFastPolicies({
    groups: { readProviderGroup: () => null },
    bindings: { readProviderGroupBinding: () => null },
  });
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => ({
      id: 'codex-cold', agentKind: 'codex', model: 'gpt-6.3-astra', providerId: 'openai',
      effort: null, fastMode: row.fastMode, agentDeviceId: null, remoteHostId: null,
    }),
    closeSession: async () => {},
    closeSessionIfCurrent: async () => undefined,
  } as unknown as ReturnType<Parameters<typeof createHostRuntimeSelection>[0]['getMaker']>;
  const selection = createHostRuntimeSelection({
    userDataDir: profile,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    createSubscriptionFastPolicy: (...args) => sharedPolicies.policies.createSubscriptionFastPolicy(...args),
    getMaker: () => maker,
    getMakerIfReady: () => maker,
    publish: () => {},
    readOwnerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    createDbMessage: async () => {},
    pendingHandoff: createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish: () => {}, log: quiet }),
    listProviderViews: async () => catalog.providers.map(provider => ({ ...provider, connected: true })),
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: {
      contextRecoveryRollover: () => null,
      isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => new AbortController().signal,
    } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });

  const runtimePolicy = sharedPolicies.policies.createSubscriptionFastPolicy('codex-cold', () => 'openai');
  runtimePolicy.onFastModeChanged!(false);
  assert.equal(runtimePolicy.isRequestAllowed!(), false);
  assert.deepEqual(
    sharedPolicies.requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, 'codex-cold', 'openai'),
    { type: 'response.create', service_tier: 'default' },
  );

  await selection.setFastMode('codex-cold', true);
  assert.equal(runtimePolicy.isRequestAllowed!(), true);
  assert.equal(
    sharedPolicies.requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, 'codex-cold', 'openai'),
    null,
  );
});
