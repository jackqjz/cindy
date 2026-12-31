import { BUNDLED_CATALOG } from '@cindy/model-providers';
import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { setActiveCatalog } from '../../maker-host/active-catalog.js';
import { clearSessionProvider } from '../../maker-host/session-provider-store.js';
import { createSubscriptionFastPolicies } from '../../maker-host/subscriptionFastPolicyCore.js';
import { createSubscriptionFastRequestPolicy } from '../../maker-host/subscriptionFastRequestCore.js';
import { createSetSessionFastMode, createStagePendingUserRuntimeAxis } from '../sessionRuntimeAxisSettings.js';
import { createPendingAgentSwitchRegistry, type MakerSessionAgentSwitchHandlerDeps, type PendingAgentSwitchIntent, type PendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';

const ENGINE = 'acp-plugin:antigravity:agy';

describe('createStagePendingUserRuntimeAxis (plugin engine remote target)', () => {
  function setup(overrides: Partial<MakerSessionAgentSwitchHandlerDeps> = {}, registry?: PendingAgentSwitchRegistry) {
    const pending = new Map<string, PendingAgentSwitchIntent>();
    const onPendingSwitchChanged = vi.fn();
    const wakeSessionInputAfterCredentialSwitch = vi.fn();
    const admitPluginEngineTarget = vi.fn();
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { model: string; effort?: string; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: target.effort === 'high' || target.effort === 'max' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'default' as const,
      engineName: 'Antigravity',
    }));
    const agentSwitchDeps = {
      getSessionRow: vi.fn(async () => ({
        id: 's1',
        status: 'active',
        agentKind: 'cc',
        model: 'claude-sonnet-4',
        providerId: null,
        agentDeviceId: null,
        remoteHostId: null,
        orcaRole: null,
        sdkSessionId: 'sdk-1',
        permissionMode: 'default',
      })),
      admitPluginEngineTarget,
      admitRemotePluginEngineTarget,
      onPendingSwitchChanged,
      ...overrides,
    } as unknown as MakerSessionAgentSwitchHandlerDeps;

    const stage = createStagePendingUserRuntimeAxis({
      agentSwitchDeps,
      readUsableAgentDeviceProviders: vi.fn(async () => []),
      agentSwitchPending: registry ?? ({
        set: (id: string, intent: PendingAgentSwitchIntent) => { pending.set(id, intent); },
      } as never),
      getDesktopProviderService: () => ({ listProviders: async () => [] }) as never,
      persistSessionFields: vi.fn(async () => {}),
      wakeSessionInputAfterCredentialSwitch,
    });
    return { stage, pending, admitPluginEngineTarget, admitRemotePluginEngineTarget, onPendingSwitchChanged };
  }

  const remoteIntent: PendingAgentSwitchIntent = {
    targetAgentKind: 'acp',
    model: 'gemini-4-neon',
    providerId: ENGINE,
    targetAgentDeviceId: 'studio',
    effort: 'high',
    fastMode: false,
  };

  it('admits effort changes against the remote device instead of the local plugin registry', async () => {
    const { stage, pending, admitPluginEngineTarget, admitRemotePluginEngineTarget, onPendingSwitchChanged } = setup({
      admitPluginEngineTarget: undefined,
    });

    const result = await stage('s1', remoteIntent, { effort: 'max' }, vi.fn());

    expect(result).toEqual({ deferred: true, pendingUntilSend: true });
    expect(admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('studio', {
      providerId: ENGINE,
      model: 'gemini-4-neon',
      effort: 'max',
      carriedFastMode: false,
      permissionMode: 'default',
    });
    expect(pending.get('s1')).toMatchObject({ targetAgentKind: 'acp', targetAgentDeviceId: 'studio', effort: 'max', fastMode: false });
    expect(onPendingSwitchChanged).toHaveBeenCalledOnce();
  });

  it('stages a speed change through the same admission and keeps it across later effort edits', async () => {
    const { stage, pending, admitRemotePluginEngineTarget } = setup();
    await stage('s1', remoteIntent, { fastMode: 'ultrafast' }, vi.fn());
    expect(admitRemotePluginEngineTarget).toHaveBeenLastCalledWith('studio', expect.objectContaining({ fastMode: 'ultrafast' }));
    await stage('s1', pending.get('s1')!, { effort: 'max' }, vi.fn());
    expect(admitRemotePluginEngineTarget).toHaveBeenLastCalledWith('studio', expect.objectContaining({ carriedFastMode: 'ultrafast' }));
    expect(pending.get('s1')).toMatchObject({ effort: 'max', fastMode: 'ultrafast' });
  });

  it('keeps revised remote effort on restart and rejects an outdated edit', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const registry = createPendingAgentSwitchRegistry(store);
    await registry.set('s1', { ...remoteIntent, rememberRemoteSelection: true });
    const previous = registry.get('s1')!;
    const { stage } = setup({}, registry);
    await stage('s1', previous, { effort: 'max' }, vi.fn());

    const reopened = createPendingAgentSwitchRegistry(store);
    await reopened.restore?.('s1');
    expect(reopened.get('s1')).toMatchObject({ targetAgentDeviceId: 'studio', effort: 'max' });
    await expect(stage('s1', previous, { effort: 'high' }, vi.fn())).rejects.toThrow('choice changed');
    await reopened.restore?.('s1');
    expect(reopened.get('s1')?.effort).toBe('max');
  });

  it('rejects unsupported effort levels on the remote plugin engine with INVALID_PARAMS', async () => {
    const { stage, pending } = setup();

    await expect(stage('s1', remoteIntent, { effort: 'minimal' }, vi.fn()))
      .rejects.toThrow('[INVALID_PARAMS]');
    expect(pending.has('s1')).toBe(false);
  });

  it('fails closed with PRECONDITION_FAILED when remote plugin engine admission is unavailable', async () => {
    const { stage } = setup({ admitRemotePluginEngineTarget: undefined });

    await expect(stage('s1', remoteIntent, { effort: 'max' }, vi.fn()))
      .rejects.toThrow('[PRECONDITION_FAILED]');
  });
});

describe('createSetSessionFastMode subscription suppression recovery', () => {
  afterEach(() => {
    clearCurrentDbClient();
    clearSessionProvider('cold-codex');
    clearSessionProvider('cold-codex-implicit');
    clearSessionProvider('pending-codex');
    clearSessionProvider('prohibited-codex');
    setActiveCatalog(BUNDLED_CATALOG);
  });

  function setupFastMode(options: {
    sessionId: string;
    providerId: string | null;
    pendingIntent?: PendingAgentSwitchIntent;
    groupAllowsFast?: boolean;
  }) {
    const { sessionId, providerId, pendingIntent, groupAllowsFast = true } = options;
    const catalog = structuredClone(BUNDLED_CATALOG);
    const openai = catalog.providers.find(p => p.id === 'openai')!;
    openai.auth = { method: 'oauth', native: 'codex' };
    setActiveCatalog(catalog);

    const row = {
      status: 'active',
      remoteHostId: null,
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId,
      agentDeviceId: null,
      baseline: null,
    };
    setCurrentDbClient({
      drizzle: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [row],
            }),
          }),
        }),
      },
    } as never, 'owner-fast-test');

    const policies = createSubscriptionFastPolicies({
      readProviderGroupBinding: () => (groupAllowsFast ? null : { providerId: 'openai' } as never),
      readProviderGroup: () => (groupAllowsFast ? null : { allowFast: false } as never),
    });
    const requestPolicy = createSubscriptionFastRequestPolicy({
      createSubscriptionFastPolicy: policies.createSubscriptionFastPolicy,
    });
    const persisted: Array<Record<string, unknown>> = [];
    const staged = vi.fn(async () => ({ deferred: true, pendingUntilSend: true }));
    const setFastMode = createSetSessionFastMode({
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: { agentKind: 'codex', model: 'gpt-6.3-astra', providerId, agentDeviceId: null, effort: null, fastMode: false },
        effective: { agentKind: 'codex', model: 'gpt-6.3-astra', providerId, agentDeviceId: null, effort: null, fastMode: false },
        pendingMutation: null,
      })) as never,
      updateScheduledPreference: vi.fn(async () => true),
      agentSwitchPending: {
        get: (id: string) => (id === sessionId ? pendingIntent : undefined),
      } as never,
      readUsableAgentDeviceProviders: vi.fn(async () => []),
      stagePendingUserRuntimeAxis: staged as never,
      updateSavedScheduledAxis: vi.fn(async () => false),
      resolvePendingRuntimeAxisPatch: vi.fn(async (_id, patch) => patch),
      maker: {
        getSession: () => undefined,
        closeSession: vi.fn(async () => {}),
        closeSessionIfCurrent: vi.fn(async () => undefined),
      },
      recoverRemoteRuntimeAxisPersistence: vi.fn(async () => {}),
      assertReviewSettingsUnlocked: vi.fn(async () => {}),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, sessionId, { admitted: false }),
      markRemoteSettingPersistedInsideHandler: vi.fn(),
      persistSessionFields: vi.fn(async (_id, patch) => { persisted.push(patch as Record<string, unknown>); }),
      getDesktopProviderService: () => ({ listProviders: async () => catalog.providers }) as never,
      createSubscriptionFastPolicy: policies.createSubscriptionFastPolicy,
      updateDeferredRouteFastMode: undefined,
      getPendingCredentialSwitchHolder: () => null,
      log: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });

    return { policies, requestPolicy, setFastMode, persisted, staged };
  }

  it('clears stale suppression when Fast is enabled on a cold session with explicit providerId', async () => {
    const sessionId = 'cold-codex';
    const { policies, requestPolicy, setFastMode, persisted } = setupFastMode({ sessionId, providerId: 'openai' });
    const policy = policies.createSubscriptionFastPolicy(sessionId, () => 'openai');

    policy.onFastModeChanged!(false);
    expect(policy.isRequestAllowed!()).toBe(false);
    expect(requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, sessionId, 'openai'))
      .toMatchObject({ service_tier: 'default' });

    await setFastMode(sessionId, true);

    expect(persisted).toEqual([{ fastMode: true }]);
    expect(policy.isRequestAllowed!()).toBe(true);
    expect(requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, sessionId, 'openai'))
      .toBeNull();
  });

  it('clears stale suppression when Fast is enabled on a cold Codex session with implicit null providerId', async () => {
    const sessionId = 'cold-codex-implicit';
    const { policies, requestPolicy, setFastMode } = setupFastMode({ sessionId, providerId: null });
    const policy = policies.createSubscriptionFastPolicy(sessionId, () => 'openai');

    policy.onFastModeChanged!(false);
    expect(policy.isRequestAllowed!()).toBe(false);

    await setFastMode(sessionId, true);

    expect(policy.isRequestAllowed!()).toBe(true);
    expect(requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, sessionId, 'openai'))
      .toBeNull();
  });

  it('clears stale suppression when Fast is enabled against a pending user Codex switch', async () => {
    const sessionId = 'pending-codex';
    const { policies, requestPolicy, setFastMode, staged } = setupFastMode({
      sessionId,
      providerId: 'anthropic',
      pendingIntent: {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        fastMode: false,
      },
    });
    const policy = policies.createSubscriptionFastPolicy(sessionId, () => 'openai');

    policy.onFastModeChanged!(false);
    expect(policy.isRequestAllowed!()).toBe(false);

    await setFastMode(sessionId, true);

    expect(staged).toHaveBeenCalledWith(sessionId, expect.objectContaining({ targetAgentKind: 'codex' }), { fastMode: true }, expect.any(Function));
    expect(policy.isRequestAllowed!()).toBe(true);
    expect(requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, sessionId, 'openai'))
      .toBeNull();
  });

  it('keeps suppression active and clamps persisted Fast to false when subscription Fast is disallowed', async () => {
    const sessionId = 'prohibited-codex';
    const { policies, requestPolicy, setFastMode, persisted } = setupFastMode({
      sessionId,
      providerId: 'openai',
      groupAllowsFast: false,
    });
    const policy = policies.createSubscriptionFastPolicy(sessionId, () => 'openai');

    policy.onFastModeChanged!(false);

    await setFastMode(sessionId, true);

    expect(persisted).toEqual([{ fastMode: false }]);
    expect(policy.isRequestAllowed!()).toBe(false);
    expect(requestPolicy.restrictSubscriptionRequest({ type: 'response.create', service_tier: 'priority' }, sessionId, 'openai'))
      .toMatchObject({ service_tier: 'default' });
  });
});
