import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { WebSocketServer } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { CodexAgent, withFastModePolicy, type Logger } from '@cindy/maker-core';
import { createAnthropicCompatProxy, createWebSocketMessageTransform } from '@cindy/anthropic-compat-proxy';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { setActiveCatalog } from '../active-catalog.js';
import { createSubscriptionFastPolicies } from '../subscriptionFastPolicyCore.js';
import { createSubscriptionFastRequestPolicy } from '../subscriptionFastRequestCore.js';
import { createSetSessionFastMode } from '../../maker-ipc/sessionRuntimeAxisSettings.js';
import { createSharedTaskSettingGuard } from '../../maker-ipc/sharedTaskSetting.js';

const binaryPath = process.env.CINDY_TEST_CODEX_BINARY;
const logger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => logger,
};

describe.skipIf(!binaryPath)('native Codex WebSocket fast suppression recovery', () => {
  it('transmits service_tier priority over WebSocket after cold setFastMode re-enables a suppressed session', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cindy-ws-priority-native-'));
    const home = path.join(root, 'codex');
    const workingDir = path.join(root, 'work');
    await mkdir(home, { recursive: true });
    await mkdir(workingDir, { recursive: true });

    const catalog = structuredClone(BUNDLED_CATALOG);
    const openai = catalog.providers.find(p => p.id === 'openai')!;
    openai.auth = { method: 'oauth', native: 'codex' };
    setActiveCatalog(catalog);

    const sessionId = 'native-ws-priority-recovery';
    const policies = createSubscriptionFastPolicies({
      readProviderGroupBinding: () => null,
      readProviderGroup: () => null,
    });
    const requestPolicy = createSubscriptionFastRequestPolicy({
      createSubscriptionFastPolicy: policies.createSubscriptionFastPolicy,
    });

    const captured: Array<{ transport: 'ws' | 'http'; service_tier: unknown; model: unknown }> = [];
    let seq = 0;

    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          models: [{
            slug: 'gpt-6.3-astra',
            display_name: 'gpt-6.3-astra',
            default_reasoning_level: 'medium',
            supported_reasoning_levels: [{ effort: 'medium', description: 'Medium' }],
            service_tiers: [{ id: 'priority', name: 'Fast' }],
            shell_type: 'shell_command',
            visibility: 'list',
            supported_in_api: true,
            priority: 1,
            context_window: 272000,
          }],
        }));
        return;
      }
      if (req.url?.includes('/responses')) {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        captured.push({ transport: 'http', service_tier: parsed.service_tier ?? null, model: parsed.model });
        seq += 1;
        const tier = typeof parsed.service_tier === 'string' ? parsed.service_tier : 'default';
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.end([
          { type: 'response.created', response: { id: `resp_http_${seq}`, service_tier: tier } },
          { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${seq}`, content: [{ type: 'output_text', text: 'ok' }] } },
          { type: 'response.completed', response: { id: `resp_http_${seq}`, service_tier: tier, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({}));
    });

    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        if (parsed.type !== 'response.create') return;
        captured.push({ transport: 'ws', service_tier: parsed.service_tier ?? null, model: parsed.model });
        seq += 1;
        const tier = typeof parsed.service_tier === 'string' ? parsed.service_tier : 'default';
        ws.send(JSON.stringify({ type: 'response.created', response: { id: `resp_ws_${seq}`, service_tier: tier } }));
        ws.send(JSON.stringify({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_ws_${seq}`, content: [{ type: 'output_text', text: 'ok' }] } }));
        ws.send(JSON.stringify({ type: 'response.completed', response: { id: `resp_ws_${seq}`, service_tier: tier, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }));
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const proxy = await createAnthropicCompatProxy({
      upstream: `${endpoint}/backend-api/codex`,
      resolveWebSocketUpstream: () => `${endpoint}/backend-api/codex`,
      transformRequest: [],
      routingTransform: () => requestPolicy.withSubscriptionFastRequestPolicy(null, { sessionId, providerId: 'openai' }),
      webSocketTransforms: () => ({
        outbound: createWebSocketMessageTransform(true, (message) => {
          try {
            const parsed = JSON.parse(message.toString('utf8')) as Record<string, unknown>;
            const restricted = requestPolicy.restrictSubscriptionRequest(parsed, sessionId, 'openai');
            return restricted ? Buffer.from(JSON.stringify(restricted)) : message;
          } catch {
            return message;
          }
        }),
        inbound: new PassThrough(),
      }),
    });

    await writeFile(path.join(home, 'config.toml'), [
      'model="gpt-6.3-astra"',
      'model_provider="cindy_openai"',
      'service_tier="default"',
      'cli_auth_credentials_store="file"',
      `chatgpt_base_url="${endpoint}"`,
      'check_for_update_on_startup=false',
      '[analytics]',
      'enabled=false',
      '[model_providers.cindy_openai]',
      'name="Cindy OpenAI"',
      `base_url="${proxy.url}"`,
      'wire_api="responses"',
      'requires_openai_auth=true',
      'supports_websockets=true',
      'request_max_retries=0',
    ].join('\n'));

    const token = `test.${Buffer.from(JSON.stringify({
      exp: 4102444800,
      'https://api.openai.com/auth': { chatgpt_account_id: 'fixture', chatgpt_plan_type: 'pro' },
    })).toString('base64url')}.synthetic`;
    await writeFile(path.join(home, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { id_token: token, access_token: token, refresh_token: 'synthetic-refresh', account_id: 'fixture' },
      last_refresh: new Date().toISOString(),
    }));

    const dbRow = {
      status: 'active',
      remoteHostId: null,
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      agentDeviceId: null,
      baseline: null,
      fastMode: false as boolean | 'ultrafast',
    };
    setCurrentDbClient({
      drizzle: {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [dbRow] }) }) }),
      },
    } as never, 'owner-native-ws');

    const setFastMode = createSetSessionFastMode({
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: { agentKind: 'codex', model: 'gpt-6.3-astra', providerId: 'openai', agentDeviceId: null, effort: null, fastMode: dbRow.fastMode },
        effective: { agentKind: 'codex', model: 'gpt-6.3-astra', providerId: 'openai', agentDeviceId: null, effort: null, fastMode: dbRow.fastMode },
        pendingMutation: null,
      })) as never,
      updateScheduledPreference: vi.fn(async () => true),
      agentSwitchPending: { get: () => undefined } as never,
      readUsableAgentDeviceProviders: vi.fn(async () => []),
      stagePendingUserRuntimeAxis: vi.fn(async () => ({ deferred: true })) as never,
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
      persistSessionFields: vi.fn(async (_id, patch) => { Object.assign(dbRow, patch); }),
      getDesktopProviderService: () => ({ listProviders: async () => catalog.providers }) as never,
      createSubscriptionFastPolicy: policies.createSubscriptionFastPolicy,
      updateDeferredRouteFastMode: undefined,
      getPendingCredentialSwitchHolder: () => null,
      log: logger as never,
    });

    const agent = new CodexAgent({
      binaryPath: binaryPath!,
      logger,
      runtimeConfig: {},
      resolveCodexLocalAuthPolicy: () => 'legacy-shared',
      prepareCodexExtraSpawnConfig: async () => ({ extraArgs: [], extraEnv: {}, codexProxyActive: true }),
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          HOME: root, USERPROFILE: root, CODEX_HOME: home, TMPDIR: root, TEMP: root, TMP: root,
          OPENAI_API_KEY: '', CODEX_API_KEY: '',
          HTTP_PROXY: endpoint, HTTPS_PROXY: endpoint, ALL_PROXY: endpoint,
          NO_PROXY: '127.0.0.1,localhost',
        }),
      },
    });

    const runTurn = async (handle: ReturnType<typeof withFastModePolicy>) => {
      let done = 0;
      const errors: unknown[] = [];
      const events = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'error') errors.push(event);
          if (event.type === 'done') { done += 1; break; }
        }
      })();
      await handle.send({ type: 'user', content: 'hi' }, { throwOnStartFailure: true });
      await expect.poll(() => done, { timeout: 15_000 }).toBe(1);
      await events;
      expect(errors).toEqual([]);
    };

    try {
      const policy1 = policies.createSubscriptionFastPolicy(sessionId, () => 'openai');
      const h1 = withFastModePolicy(await agent.startSession({
        sessionId, providerId: 'openai', model: 'gpt-6.3-astra', workingDir, fastMode: true, fastModePolicy: policy1,
      }), policy1);
      await runTurn(h1);
      await h1.setFastMode!(false);
      await runTurn(h1);
      await h1.close();

      expect(policy1.isRequestAllowed!()).toBe(false);

      await setFastMode(sessionId, true);
      expect(dbRow.fastMode).toBe(true);
      expect(policy1.isRequestAllowed!()).toBe(true);

      const policy2 = policies.createSubscriptionFastPolicy(sessionId, () => 'openai');
      const effectiveFastAtStart = policy2.isRequestAllowed!() ? dbRow.fastMode : false;
      const h2 = withFastModePolicy(await agent.startSession({
        sessionId, providerId: 'openai', model: 'gpt-6.3-astra', workingDir, fastMode: effectiveFastAtStart, fastModePolicy: policy2,
      }), policy2);
      await runTurn(h2);
      await h2.close();

      expect(captured).toHaveLength(3);
      expect(captured[0]).toMatchObject({ transport: 'ws', service_tier: 'priority' });
      expect(captured[1].service_tier).not.toBe('priority');
      expect(captured[2]).toMatchObject({ transport: 'ws', service_tier: 'priority' });
    } finally {
      clearCurrentDbClient();
      setActiveCatalog(BUNDLED_CATALOG);
      await agent.dispose();
      await proxy.dispose();
      wss.close();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 60_000);
});
