// @vitest-environment jsdom
import { renderHook, act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedModelEntry } from '@cindy/model-providers';

import { useUnifiedRowActions } from '@/components/new-chat/useUnifiedRowActions';
import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import { resolveUnifiedRowConfig } from '@/components/new-chat/unifiedModelSelection';
import {
  __resetForTest as resetProviderMemory,
  getProviderModelEffort,
  getProviderModelFast,
  setProviderModelChoice,
  setProviderModelFast,
  setProviderModelMemoryOwner,
} from '@/state/providerModelMemory';
import { getFastModeForModel, setFastModeForModel } from '@/state/newMakerDraft';

describe('cross-engine and source-route Fast mode persistence', () => {
  beforeEach(() => {
    resetProviderMemory();
    setProviderModelMemoryOwner('owner-fast-test');
  });

  it('writes and clears non-live merged source-route row preferences under the underlying provider identity', () => {
    const setEffort = vi.fn();
    const setFast = vi.fn();
    const clearEffort = vi.fn();
    const clearFast = vi.fn();
    const modelMemory: ModelMemoryAccessors = {
      getEffort: vi.fn(),
      setEffort,
      clearEffort,
      getFast: vi.fn(),
      setFast,
      clearFast,
    };
    const entry: UnifiedModelEntry = {
      providerId: 'source-route:src:openai-merged',
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      candidates: ['codex'],
      recommended: 'codex',
      nativeAgent: 'codex',
      capabilities: {
        codex: {
          agent: 'codex',
          wireModelId: 'gpt-6.3-astra',
          contextWindow: 400_000,
          contextWindowVerified: true,
          efforts: ['medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'xhigh',
          defaultEffortSource: 'catalog',
          supportsFastMode: true,
          supportsUltrafastMode: false,
          thinkingToggle: false,
        },
      },
    };
    const config = resolveUnifiedRowConfig({
      entry,
      agentFastModeCapable: () => true,
    });
    const anchor = {
      kind: 'model' as const,
      providerId: 'source-route:src:openai-merged',
      modelId: 'gpt-6.3-astra',
    };

    const { result } = renderHook(() =>
      useUnifiedRowActions({
        interactionDisabled: false,
        isLiveRow: () => false,
        liveEffort: 'high',
        liveFast: false,
        modelMemory,
        resolveStoredIdentity: (providerId, modelId) =>
          providerId === 'source-route:src:openai-merged'
            ? { providerId: 'openai', modelId }
            : null,
        onSelect: vi.fn(),
        onFavoriteFlash: vi.fn(),
        onBeforeRemoveFavorite: vi.fn(),
      }),
    );

    act(() => {
      void result.current.applyEffort(anchor, entry, config, 'max');
      void result.current.applyFast(anchor, entry, config, true);
    });

    expect(setEffort).toHaveBeenCalledWith('codex', 'openai', 'gpt-6.3-astra', 'max');
    expect(setFast).toHaveBeenCalledWith('codex', 'openai', 'gpt-6.3-astra', true);

    act(() => {
      void result.current.resetToRecommended(anchor, entry, config);
    });

    expect(clearEffort).toHaveBeenCalledWith('codex', 'openai', 'gpt-6.3-astra');
    expect(clearFast).toHaveBeenCalledWith('codex', 'openai', 'gpt-6.3-astra');
  });

  it('keeps remembered Fast mode on Fast-capable providers when a non-Fast-capable provider omits Fast writes', () => {
    setProviderModelChoice('codex', 'openai', 'gpt-6.3-astra', 'max');
    setProviderModelFast('codex', 'openai', 'gpt-6.3-astra', true);
    setFastModeForModel('gpt-6.3-astra', true);

    setProviderModelChoice('codex', 'openai-api', 'gpt-6.3-astra', 'max');

    expect(getProviderModelEffort('codex', 'openai', 'gpt-6.3-astra')).toBe('max');
    expect(getProviderModelFast('codex', 'openai', 'gpt-6.3-astra')).toBe(true);
    expect(getFastModeForModel('gpt-6.3-astra')).toBe(true);
  });
});
