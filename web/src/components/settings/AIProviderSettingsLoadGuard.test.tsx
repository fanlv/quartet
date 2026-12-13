import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ACPSettings } from './ACPSettings';
import { AIProviderDefaultsSettings } from './AIProviderDefaultsSettings';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

const aiProviderListResponse = {
  code: 0,
  ai_provider_list: [{
    ai_provider_id: 'ai-provider-one',
    type: 'ai-provider-one',
    model_id: '',
    display_name: 'AI Provider One',
    icon_url: '',
    available: true,
    models: { availableModels: [], currentModelId: '' },
  }],
};

const selectableModels = {
  currentModelId: 'standard-model',
  availableModels: [
    { modelId: 'standard-model', name: 'Standard Model' },
    { modelId: 'alternate-model', name: 'Alternate Model' },
  ],
};

describe('AI Provider settings load guards', () => {
  it('keeps AI Provider defaults read-only when the settings snapshot fails to load', async () => {
    const user = userEvent.setup();
    let settingsAttempts = 0;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === 'PUT') throw new Error(`Unexpected write request: ${url}`);
      if (url === '/api/v1/ai-provider/list') return jsonResponse(aiProviderListResponse);
      if (url === '/api/v1/ai-provider/catalog') {
        return jsonResponse({
          code: 0,
          aiProviders: [{ ai_provider_id: 'ai-provider-one', display_name: 'AI Provider One', installed: true }],
        });
      }
      if (url === '/api/v1/config/settings/get') {
        settingsAttempts += 1;
        if (settingsAttempts === 1) {
          return jsonResponse({ code: -1, msg: 'read settings file failed: injected' }, { status: 500 });
        }
        return jsonResponse({ code: 0, settings: { ai_provider_prefs: {} } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<AIProviderDefaultsSettings />);

    expect(await screen.findByRole('alert')).toHaveTextContent('read settings file failed: injected');
    expect(screen.queryByTestId('ai-provider-defaults-save-button')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ai-provider-defaults-save-button')).toBeDisabled();
  });

  it('does not create a saveable environment template after a settings business error', async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === 'PUT') throw new Error(`Unexpected write request: ${url}`);
      if (url === '/api/v1/ai-provider/list') return jsonResponse(aiProviderListResponse);
      if (url === '/api/v1/ai-provider/catalog') {
        return jsonResponse({
          code: 0,
          aiProviders: [{ ai_provider_id: 'ai-provider-one', display_name: 'AI Provider One', installed: true }],
        });
      }
      if (url === '/api/v1/config/settings/get') {
        return jsonResponse({ code: -1, msg: 'settings snapshot unavailable' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<ACPSettings />);

    expect(await screen.findByRole('alert')).toHaveTextContent('settings snapshot unavailable');
    expect(screen.queryByTestId('acp-settings-save-button')).toBeNull();
    expect(screen.queryByDisplayValue('http_proxy')).toBeNull();
    await waitFor(() => {
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    });
  });

  it('saves only the AI Provider whose defaults were changed', async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === '/api/v1/ai-provider/list') {
        return jsonResponse({
          code: 0,
          ai_provider_list: [
            {
              ...aiProviderListResponse.ai_provider_list[0],
              models: selectableModels,
            },
            {
              ...aiProviderListResponse.ai_provider_list[0],
              ai_provider_id: 'ai-provider-two',
              type: 'ai-provider-two',
              display_name: 'AI Provider Two',
            },
          ],
        });
      }
      if (url === '/api/v1/config/settings/get') {
        return jsonResponse({ code: 0, settings: { ai_provider_prefs: {} } });
      }
      if (url === '/api/v1/ai-provider/config') return jsonResponse({ code: 0 });
      if (init?.method === 'PUT') {
        writes.push(url);
        return jsonResponse({ code: 0 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<AIProviderDefaultsSettings />);

    const save = await screen.findByTestId('ai-provider-defaults-save-button');
    expect(save).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Default Model' }));    await user.click(screen.getByRole('button', { name: 'Alternate Model' }));
    expect(save).toBeEnabled();
    await user.click(save);

    expect(await screen.findByText('Saved successfully')).toBeTruthy();
    expect(writes).toEqual(['/api/v1/config/settings/ai-provider/ai-provider-one/prefs']);
    expect(save).toBeDisabled();
  });

  it('keeps only failed AI Provider defaults dirty after a partial save', async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    let failAIProviderTwo = true;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === '/api/v1/ai-provider/list') {
        return jsonResponse({
          code: 0,
          ai_provider_list: [
            {
              ...aiProviderListResponse.ai_provider_list[0],
              models: selectableModels,
            },
            {
              ...aiProviderListResponse.ai_provider_list[0],
              ai_provider_id: 'ai-provider-two',
              type: 'ai-provider-two',
              display_name: 'AI Provider Two',
              models: selectableModels,
            },
          ],
        });
      }
      if (url === '/api/v1/config/settings/get') {
        return jsonResponse({ code: 0, settings: { ai_provider_prefs: {} } });
      }
      if (url === '/api/v1/ai-provider/config') return jsonResponse({ code: 0 });
      if (init?.method === 'PUT') {
        writes.push(url);
        if (url.endsWith('/ai-provider-two/prefs') && failAIProviderTwo) {
          return jsonResponse({ code: -1, msg: 'AI Provider two save failed' }, { status: 500 });
        }
        return jsonResponse({ code: 0 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<AIProviderDefaultsSettings />);

    const save = await screen.findByTestId('ai-provider-defaults-save-button');
    await user.click(screen.getByRole('button', { name: 'Default Model' }));    await user.click(screen.getByRole('button', { name: 'Alternate Model' }));
    await user.click(screen.getByText('AI Provider Two'));
    await user.click(screen.getByRole('button', { name: 'Default Model' }));    await user.click(screen.getByRole('button', { name: 'Alternate Model' }));
    await user.click(save);

    expect(await screen.findByText(/AI Provider two save failed/)).toBeTruthy();
    expect(writes).toEqual([
      '/api/v1/config/settings/ai-provider/ai-provider-one/prefs',
      '/api/v1/config/settings/ai-provider/ai-provider-two/prefs',
    ]);

    failAIProviderTwo = false;
    await user.click(save);
    expect(await screen.findByText('Saved successfully')).toBeTruthy();
    expect(writes).toEqual([
      '/api/v1/config/settings/ai-provider/ai-provider-one/prefs',
      '/api/v1/config/settings/ai-provider/ai-provider-two/prefs',
      '/api/v1/config/settings/ai-provider/ai-provider-two/prefs',
    ]);
    expect(save).toBeDisabled();
  });
});
