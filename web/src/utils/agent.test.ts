import { describe, expect, it, vi } from 'vitest';
import {
  findMainAgent,
  getLastUsedAgentId,
  loadAgentPrefs,
  migrateAgentPrefsToServer,
  registerAgentPrefs,
  registerAgentColors,
  saveAgentPrefs,
  setLastUsedAgentId,
  validAgentDefaultModel,
  agentColor,
} from './agent';

describe('agent utils', () => {
  it('uses the main Agent selected by the server', () => {
    const ordinary = { id: 'agent-1', isMain: false };
    const main = { id: 'agent-example', isMain: true };
    expect(findMainAgent([ordinary, main])).toBe(main);
    expect(findMainAgent([ordinary])).toBeUndefined();
  });

  it('prefers server and registered colors and falls back to stable colors', () => {
    expect(agentColor(undefined)).toBe('#cbd5e1');
    expect(agentColor({ id: 'agent-server', color: '#123456' })).toBe('#123456');

    registerAgentColors([{ id: 'agent-registered', color: '#abcdef' }]);
    expect(agentColor('agent-registered')).toBe('#abcdef');
    expect(agentColor({ id: 'agent-registered' })).toBe('#abcdef');

    const first = agentColor('agent-hash-only');
    const second = agentColor('agent-hash-only');
    expect(first).toMatch(/^#[0-9a-f]{6}$/);
    expect(second).toBe(first);
  });

  it('loads, saves and removes per-agent preferences', () => {
    expect(loadAgentPrefs('agent-prefs')).toEqual({});

    saveAgentPrefs('agent-prefs', { defaultAIProvider: 'quartet', defaultModel: 'opus' });
    expect(loadAgentPrefs('agent-prefs')).toEqual({ defaultAIProvider: 'quartet', defaultModel: 'opus' });

    saveAgentPrefs('agent-prefs', {});
    expect(loadAgentPrefs('agent-prefs')).toEqual({});
  });

  it('ignores invalid preference payloads and storage errors', () => {
    localStorage.setItem('agentPrefs_agent-bad', '{bad json');
    expect(loadAgentPrefs('agent-bad')).toEqual({});

    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(loadAgentPrefs('agent-error')).toEqual({});
    getItem.mockRestore();

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(() => setLastUsedAgentId('agent-error')).not.toThrow();
    setItem.mockRestore();
  });

  it('stores and restores last used agent id', () => {
    expect(getLastUsedAgentId()).toBeUndefined();

    setLastUsedAgentId('agent-last');
    expect(getLastUsedAgentId()).toBe('agent-last');
  });

  it('keeps only models exposed by the selected AI Provider', () => {
    const models = [{ modelId: 'owned-model' }];
    expect(validAgentDefaultModel('owned-model', models)).toBe('owned-model');
    expect(validAgentDefaultModel('other-ai-provider-model', models)).toBeUndefined();
    expect(validAgentDefaultModel(undefined, models)).toBeUndefined();
  });

  it('migrates legacy defaults with a versioned PATCH and clears local storage on success', async () => {
    localStorage.setItem('agentPrefs_agent-migrate', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'agent-migrate',
          version: 1,
          title: 'Agent',
          description: 'Desc',
          workdir: '/tmp/agent-migrate',
          defaultAIProvider: '',
          defaultModel: '',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'agent-migrate',
          defaultAIProvider: 'ai-provider-canonical',
          defaultModel: 'legacy-model',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateAgentPrefsToServer('agent-migrate', (value) => (
      value === 'legacy-ai-provider' ? 'ai-provider-canonical' : undefined
    ));

    expect(migrated).toEqual({
      defaultAIProvider: 'ai-provider-canonical',
      defaultModel: 'legacy-model',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/v1/agent/agent-migrate');
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/v1/agent/agent-migrate', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: 1,
        defaultAIProvider: 'ai-provider-canonical',
        defaultModel: 'legacy-model',
      }),
    });
    expect(localStorage.getItem('agentPrefs_agent-migrate')).toBeNull();
    expect(loadAgentPrefs('agent-migrate')).toEqual({
      defaultAIProvider: 'ai-provider-canonical',
      defaultModel: 'legacy-model',
    });
  });

  it('keeps legacy local prefs when server update fails', async () => {
    localStorage.setItem('agentPrefs_agent-fail', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'agent-fail',
          title: 'Agent',
          description: 'Desc',
          workdir: '/tmp/agent-fail',
          defaultAIProvider: '',
          defaultModel: '',
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
      });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateAgentPrefsToServer('agent-fail');

    expect(migrated).toEqual({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    });
    expect(localStorage.getItem('agentPrefs_agent-fail')).toBe(JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));
  });

  it('drops an unresolved legacy AI Provider instead of writing it back to the server', async () => {
    localStorage.setItem('agentPrefs_agent-deleted-ai-provider', JSON.stringify({
      defaultAIProvider: 'custom-deleted',
      defaultModel: 'deleted-model',
    }));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'agent-deleted-ai-provider',
        version: 4,
        title: 'Agent',
        description: 'Desc',
        workdir: '/tmp/agent-deleted-ai-provider',
        defaultAIProvider: '',
        defaultModel: '',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateAgentPrefsToServer('agent-deleted-ai-provider', () => undefined);

    expect(migrated).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('agentPrefs_agent-deleted-ai-provider')).toBeNull();
  });

  it('drops a default model that does not belong to the resolved AI Provider', async () => {
    localStorage.setItem('agentPrefs_agent-wrong-model', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'other-ai-provider-model',
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'agent-wrong-model',
          version: 3,
          defaultAIProvider: '',
          defaultModel: '',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'agent-wrong-model',
          version: 4,
          defaultAIProvider: 'ai-provider-canonical',
          defaultModel: '',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateAgentPrefsToServer(
      'agent-wrong-model',
      () => 'ai-provider-canonical',
      (_ai_providerID, modelID) => modelID === 'owned-model',
    );

    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      expectedVersion: 3,
      defaultAIProvider: 'ai-provider-canonical',
      defaultModel: '',
    });
    expect(migrated).toEqual({ defaultAIProvider: 'ai-provider-canonical', defaultModel: undefined });
  });

  it('prefers server shared prefs and clears obsolete local storage without rewriting', async () => {
    registerAgentPrefs('agent-server', {
      defaultAIProvider: 'server-ai-provider',
      defaultModel: 'server-model',
    });
    localStorage.setItem('agentPrefs_agent-server', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'agent-server',
        title: 'Agent',
        description: 'Desc',
        workdir: '/tmp/agent-server',
        defaultAIProvider: 'server-ai-provider',
        defaultModel: 'server-model',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateAgentPrefsToServer('agent-server');

    expect(migrated).toEqual({
      defaultAIProvider: 'server-ai-provider',
      defaultModel: 'server-model',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('agentPrefs_agent-server')).toBeNull();
  });
});
