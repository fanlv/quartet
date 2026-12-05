import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WORKSPACE_ID,
  getLastUsedWorkspaceId,
  isDefaultWorkspace,
  loadWorkspacePrefs,
  migrateWorkspacePrefsToServer,
  registerWorkspacePrefs,
  registerWorkspaceColors,
  saveWorkspacePrefs,
  setLastUsedWorkspaceId,
  validWorkspaceDefaultModel,
  workspaceColor,
} from './workspace';

describe('workspace utils', () => {
  it('detects the fixed default workspace id', () => {
    expect(isDefaultWorkspace(DEFAULT_WORKSPACE_ID)).toBe(true);
    expect(isDefaultWorkspace('ws-other')).toBe(false);
    expect(isDefaultWorkspace(undefined)).toBe(false);
  });

  it('prefers server and registered colors and falls back to stable colors', () => {
    expect(workspaceColor(undefined)).toBe('#cbd5e1');
    expect(workspaceColor({ id: 'ws-server', color: '#123456' })).toBe('#123456');

    registerWorkspaceColors([{ id: 'ws-registered', color: '#abcdef' }]);
    expect(workspaceColor('ws-registered')).toBe('#abcdef');
    expect(workspaceColor({ id: 'ws-registered' })).toBe('#abcdef');

    const first = workspaceColor('ws-hash-only');
    const second = workspaceColor('ws-hash-only');
    expect(first).toMatch(/^#[0-9a-f]{6}$/);
    expect(second).toBe(first);
  });

  it('loads, saves and removes per-workspace preferences', () => {
    expect(loadWorkspacePrefs('ws-prefs')).toEqual({});

    saveWorkspacePrefs('ws-prefs', { defaultAIProvider: 'quartet', defaultModel: 'opus' });
    expect(loadWorkspacePrefs('ws-prefs')).toEqual({ defaultAIProvider: 'quartet', defaultModel: 'opus' });

    saveWorkspacePrefs('ws-prefs', {});
    expect(loadWorkspacePrefs('ws-prefs')).toEqual({});
  });

  it('ignores invalid preference payloads and storage errors', () => {
    localStorage.setItem('workspacePrefs_ws-bad', '{bad json');
    expect(loadWorkspacePrefs('ws-bad')).toEqual({});

    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(loadWorkspacePrefs('ws-error')).toEqual({});
    getItem.mockRestore();

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(() => setLastUsedWorkspaceId('ws-error')).not.toThrow();
    setItem.mockRestore();
  });

  it('stores and restores last used workspace id', () => {
    expect(getLastUsedWorkspaceId()).toBeUndefined();

    setLastUsedWorkspaceId('ws-last');
    expect(getLastUsedWorkspaceId()).toBe('ws-last');
  });

  it('keeps only models exposed by the selected AI Provider', () => {
    const models = [{ modelId: 'owned-model' }];
    expect(validWorkspaceDefaultModel('owned-model', models)).toBe('owned-model');
    expect(validWorkspaceDefaultModel('other-ai-provider-model', models)).toBeUndefined();
    expect(validWorkspaceDefaultModel(undefined, models)).toBeUndefined();
  });

  it('migrates legacy defaults with a versioned PATCH and clears local storage on success', async () => {
    localStorage.setItem('workspacePrefs_ws-migrate', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'ws-migrate',
          version: 1,
          title: 'Workspace',
          description: 'Desc',
          workdir: '/tmp/ws-migrate',
          defaultAIProvider: '',
          defaultModel: '',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'ws-migrate',
          defaultAIProvider: 'ai-provider-canonical',
          defaultModel: 'legacy-model',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateWorkspacePrefsToServer('ws-migrate', (value) => (
      value === 'legacy-ai-provider' ? 'ai-provider-canonical' : undefined
    ));

    expect(migrated).toEqual({
      defaultAIProvider: 'ai-provider-canonical',
      defaultModel: 'legacy-model',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/v1/workspace/ws-migrate');
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/v1/workspace/ws-migrate', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: 1,
        defaultAIProvider: 'ai-provider-canonical',
        defaultModel: 'legacy-model',
      }),
    });
    expect(localStorage.getItem('workspacePrefs_ws-migrate')).toBeNull();
    expect(loadWorkspacePrefs('ws-migrate')).toEqual({
      defaultAIProvider: 'ai-provider-canonical',
      defaultModel: 'legacy-model',
    });
  });

  it('keeps legacy local prefs when server update fails', async () => {
    localStorage.setItem('workspacePrefs_ws-fail', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'ws-fail',
          title: 'Workspace',
          description: 'Desc',
          workdir: '/tmp/ws-fail',
          defaultAIProvider: '',
          defaultModel: '',
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
      });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateWorkspacePrefsToServer('ws-fail');

    expect(migrated).toEqual({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    });
    expect(localStorage.getItem('workspacePrefs_ws-fail')).toBe(JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));
  });

  it('drops an unresolved legacy AI Provider instead of writing it back to the server', async () => {
    localStorage.setItem('workspacePrefs_ws-deleted-ai-provider', JSON.stringify({
      defaultAIProvider: 'custom-deleted',
      defaultModel: 'deleted-model',
    }));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'ws-deleted-ai-provider',
        version: 4,
        title: 'Workspace',
        description: 'Desc',
        workdir: '/tmp/ws-deleted-ai-provider',
        defaultAIProvider: '',
        defaultModel: '',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateWorkspacePrefsToServer('ws-deleted-ai-provider', () => undefined);

    expect(migrated).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('workspacePrefs_ws-deleted-ai-provider')).toBeNull();
  });

  it('drops a default model that does not belong to the resolved AI Provider', async () => {
    localStorage.setItem('workspacePrefs_ws-wrong-model', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'other-ai-provider-model',
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'ws-wrong-model',
          version: 3,
          defaultAIProvider: '',
          defaultModel: '',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'ws-wrong-model',
          version: 4,
          defaultAIProvider: 'ai-provider-canonical',
          defaultModel: '',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateWorkspacePrefsToServer(
      'ws-wrong-model',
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
    registerWorkspacePrefs('ws-server', {
      defaultAIProvider: 'server-ai-provider',
      defaultModel: 'server-model',
    });
    localStorage.setItem('workspacePrefs_ws-server', JSON.stringify({
      defaultAIProvider: 'legacy-ai-provider',
      defaultModel: 'legacy-model',
    }));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'ws-server',
        title: 'Workspace',
        description: 'Desc',
        workdir: '/tmp/ws-server',
        defaultAIProvider: 'server-ai-provider',
        defaultModel: 'server-model',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const migrated = await migrateWorkspacePrefsToServer('ws-server');

    expect(migrated).toEqual({
      defaultAIProvider: 'server-ai-provider',
      defaultModel: 'server-model',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('workspacePrefs_ws-server')).toBeNull();
  });
});
