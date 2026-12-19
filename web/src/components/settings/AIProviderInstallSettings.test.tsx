import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { clearDeletedAIProviderLocalPreferences } from '../../utils/agent';
import { AIProviderInstallSettings } from './AIProviderInstallSettings';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

function catalogAIProvider(aiProviderId: string, overrides: Record<string, unknown> = {}) {
  return {
    ai_provider_id: aiProviderId,
    source: 'builtin',
    display_name: aiProviderId.replaceAll('-', ' '),
    icon_url: '🤖',
    definition: { bin: aiProviderId, acp_program: aiProviderId, acp_args: [] },
    supports_headless_print: false,
    deprecated: false,
    lifecycle: 'active',
    current_revision: 'revision-1',
    install_method: 'npm',
    install_commands: [`npm install -g ${aiProviderId}`],
    auto_installable: true,
    auto_uninstallable: true,
    installed: true,
    availability: 'available',
    ...overrides,
  };
}

function versionInfo(aiProviderId: string, overrides: Record<string, unknown> = {}) {
  return {
    ai_provider_id: aiProviderId,
    components: [{
      name: `${aiProviderId}-package`,
      kind: 'npm',
      current_version: '1.0.0',
      latest_version: '2.0.0',
      update_available: true,
    }],
    update_available: true,
    upgrade_supported: true,
    ...overrides,
  };
}

function installResult(aiProviderId: string, overrides: Record<string, unknown> = {}) {
  return {
    ai_provider_id: aiProviderId,
    steps: [{
      display: `upgrade ${aiProviderId}`,
      stdout: `${aiProviderId} upgraded`,
      stderr: '',
      exit_code: 0,
      timed_out: false,
      duration_ms: 25,
    }],
    installed: true,
    validation: { ok: true },
    ...overrides,
  };
}

function fetchURL(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

function requestPath(input: RequestInfo | URL): string {
  const url = fetchURL(input);
  return url.startsWith('http') ? `${new URL(url).pathname}${new URL(url).search}` : url;
}

function aiProviderCard(aiProviderName: string): HTMLElement {
  const card = screen.getByText(aiProviderName, { selector: '.ai-provider-install-name' })
    .closest<HTMLElement>('[data-testid="ai-provider-install-card"]');
  expect(card).not.toBeNull();
  return card!;
}

function expandAIProviderCard(aiProviderName: string): HTMLElement {
  const card = aiProviderCard(aiProviderName);
  const toggle = within(card).getByTestId('ai-provider-install-card-toggle');
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  return card;
}

describe('clearDeletedAIProviderLocalPreferences', () => {
  it('clears every adjacent agent preference for the deleted AI Provider', () => {
    localStorage.setItem('agentPrefs_agent-a', JSON.stringify({
      defaultAIProvider: 'custom-deleted',
      defaultModel: 'model-a',
    }));
    localStorage.setItem('agentPrefs_agent-b', JSON.stringify({
      defaultAIProvider: 'custom-deleted',
      defaultModel: 'model-b',
    }));
    localStorage.setItem('agentPrefs_agent-c', JSON.stringify({
      defaultAIProvider: 'custom-kept',
      defaultModel: 'model-c',
    }));

    clearDeletedAIProviderLocalPreferences('custom-deleted');

    expect(localStorage.getItem('agentPrefs_agent-a')).toBeNull();
    expect(localStorage.getItem('agentPrefs_agent-b')).toBeNull();
    expect(localStorage.getItem('agentPrefs_agent-c')).toBe(JSON.stringify({
      defaultAIProvider: 'custom-kept',
      defaultModel: 'model-c',
    }));
  });
});

describe('AIProviderInstallSettings batch upgrades', () => {
  it('starts every AI Provider collapsed and keeps one card expanded', async () => {
    const aiProviders = [
      catalogAIProvider('first-ai-provider', { display_name: 'First AI Provider' }),
      catalogAIProvider('second-ai-provider', { display_name: 'Second AI Provider' }),
    ];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions') return jsonResponse({ code: 0, checked_at: 10, aiProviders: [] });
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);

    await screen.findByText('First AI Provider', { selector: '.ai-provider-install-name' });
    expect(screen.queryByTestId('ai-provider-install-card-details')).not.toBeInTheDocument();
    const toggles = screen.getAllByTestId('ai-provider-install-card-toggle');
    expect(toggles).toHaveLength(2);
    expect(toggles.every((toggle) => toggle.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(within(aiProviderCard('First AI Provider')).getByTestId('ai-provider-uninstall-button')).toBeInTheDocument();

    const firstCard = expandAIProviderCard('First AI Provider');
    expect(within(firstCard).getByTestId('ai-provider-install-card-details')).toBeInTheDocument();
    expect(within(aiProviderCard('Second AI Provider')).queryByTestId('ai-provider-install-card-details')).not.toBeInTheDocument();

    const secondCard = expandAIProviderCard('Second AI Provider');
    expect(within(firstCard).queryByTestId('ai-provider-install-card-details')).not.toBeInTheDocument();
    fireEvent.click(within(secondCard).getByTestId('ai-provider-install-card-toggle'));
    expect(within(secondCard).queryByTestId('ai-provider-install-card-details')).not.toBeInTheDocument();
  });

  it('offers one-click update only for installed, supported, non-deprecated built-in candidates', async () => {
    const aiProviders = [
      catalogAIProvider('eligible-ai-provider', { display_name: 'Eligible AI Provider' }),
      catalogAIProvider('custom-ai-provider', { source: 'custom', display_name: 'Custom AI Provider' }),
      catalogAIProvider('deprecated-ai-provider', { deprecated: true }),
      catalogAIProvider('missing-ai-provider', { display_name: 'Missing AI Provider', installed: false, availability: 'not_installed' }),
      catalogAIProvider('unsupported-ai-provider'),
      catalogAIProvider('current-ai-provider'),
    ];
    vi.mocked(fetch).mockImplementation(async (input) => {
      switch (requestPath(input)) {
        case '/api/v1/ai-provider/catalog':
          return jsonResponse({ code: 0, aiProviders });
        case '/api/v1/ai-provider/catalog/deleted':
          return jsonResponse({ code: 0, aiProviders: [] });
        case '/api/v1/ai-provider/versions':
          return jsonResponse({
            code: 0,
            checked_at: 10,
            aiProviders: [
              versionInfo('eligible-ai-provider'),
              versionInfo('custom-ai-provider'),
              versionInfo('deprecated-ai-provider'),
              versionInfo('missing-ai-provider'),
              versionInfo('unsupported-ai-provider', { upgrade_supported: false }),
              versionInfo('current-ai-provider', { update_available: false }),
            ],
          });
        default:
          throw new Error(`Unexpected fetch: ${requestPath(input)}`);
      }
    });

    render(<AIProviderInstallSettings />);

    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    expect(updateAll).toBeEnabled();
    expect(updateAll).toHaveTextContent('Update all');
    expect(screen.getByText('1 AI Provider update available')).toBeInTheDocument();
    const eligibleCard = aiProviderCard('Eligible AI Provider');
    const eligibleToggle = within(eligibleCard).getByTestId('ai-provider-install-card-toggle');
    const upgradeButton = within(eligibleCard).getByTestId('ai-provider-upgrade-button');
    const uninstallButton = within(eligibleCard).getByTestId('ai-provider-uninstall-button');
    expect(eligibleToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByTestId('ai-provider-upgrade-button')).toHaveLength(1);
    expect(upgradeButton.compareDocumentPosition(eligibleToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(uninstallButton.compareDocumentPosition(eligibleToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('Missing AI Provider')).not.toBeInTheDocument();
    const search = screen.getByRole('searchbox', { name: 'Search AI providers' });
    fireEvent.change(search, { target: { value: 'missing-ai-provider' } });
    expect(screen.queryByText('Eligible AI Provider')).not.toBeInTheDocument();
    const missingCard = aiProviderCard('Missing AI Provider');
    const missingToggle = within(missingCard).getByTestId('ai-provider-install-card-toggle');
    const installButton = within(missingCard).getByTestId('ai-provider-install-button');
    expect(missingToggle).toHaveAttribute('aria-expanded', 'false');
    expect(installButton.compareDocumentPosition(missingToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('runs candidates strictly in catalog order, preserves per-ai-provider outcomes, and refreshes once at the batch end', async () => {
    const user = userEvent.setup();
    const firstUpgrade = deferred<Response>();
    const secondUpgrade = deferred<Response>();
    const calls: string[] = [];
    let catalogLoads = 0;
    let versionLoads = 0;
    const aiProviders = [
      catalogAIProvider('first-ai-provider', { display_name: 'First AI Provider' }),
      catalogAIProvider('second-ai-provider', { display_name: 'Second AI Provider' }),
    ];

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = requestPath(input);
      calls.push(`${init?.method || 'GET'} ${path}`);
      if (path === '/api/v1/ai-provider/catalog') {
        catalogLoads += 1;
        return jsonResponse({ code: 0, aiProviders });
      }
      if (path === '/api/v1/ai-provider/catalog/deleted') {
        return jsonResponse({ code: 0, aiProviders: [] });
      }
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        versionLoads += 1;
        return jsonResponse({
          code: 0,
          checked_at: versionLoads,
          aiProviders: [versionInfo('first-ai-provider'), versionInfo('second-ai-provider')],
        });
      }
      if (path === '/api/v1/ai-provider/first-ai-provider/upgrade') return firstUpgrade.promise;
      if (path === '/api/v1/ai-provider/second-ai-provider/upgrade') return secondUpgrade.promise;
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    expect(catalogLoads).toBe(1);
    expect(versionLoads).toBe(1);

    await user.click(updateAll);

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('First AI Provider (first-ai-provider)'));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Second AI Provider (second-ai-provider)'));
    expect(await screen.findByText('Completed 0 / 2')).toBeInTheDocument();
    expect(screen.getByText('Updating First AI Provider')).toBeInTheDocument();
    expect(updateAll).toBeDisabled();
    expect(screen.getByTestId('ai-provider-add-button')).toBeDisabled();
    expect(calls.filter((call) => call.includes('/upgrade'))).toEqual([
      'POST /api/v1/ai-provider/first-ai-provider/upgrade',
    ]);

    firstUpgrade.resolve(jsonResponse({
      code: 0,
      result: installResult('first-ai-provider', {
        steps: [{
          display: 'upgrade first-ai-provider',
          stdout: '',
          stderr: 'registry returned a broken package',
          exit_code: 1,
          timed_out: false,
          duration_ms: 25,
        }],
        install_error: 'complete first AI Provider failure',
        validation: undefined,
      }),
    }));

    await waitFor(() => expect(calls.filter((call) => call.includes('/upgrade'))).toEqual([
      'POST /api/v1/ai-provider/first-ai-provider/upgrade',
      'POST /api/v1/ai-provider/second-ai-provider/upgrade',
    ]));
    expect(catalogLoads).toBe(1);
    expect(versionLoads).toBe(1);
    expect(screen.getByText('Updating Second AI Provider')).toBeInTheDocument();

    secondUpgrade.resolve(jsonResponse({ code: 0, result: installResult('second-ai-provider') }));

    expect(await screen.findByText(/First AI Provider · Upgrade failed/)).toBeInTheDocument();
    expect(await screen.findByText(/Second AI Provider · Upgraded and validated/)).toBeInTheDocument();
    expect(screen.getByText(/First AI Provider · Upgrade failed/).closest('[role="alert"]')).toHaveAttribute('aria-live', 'assertive');
    expect(screen.getByText(/Second AI Provider · Upgraded and validated/).closest('[role="status"]')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByText('complete first AI Provider failure')).toBeInTheDocument();
    await waitFor(() => {
      expect(catalogLoads).toBe(2);
      expect(versionLoads).toBe(2);
      expect(screen.queryByTestId('ai-provider-batch-upgrade-progress')).not.toBeInTheDocument();
    });
    expect(calls.filter((call) => call === 'GET /api/v1/ai-provider/versions?force=1')).toHaveLength(1);
  });

  it('does not start or refresh a batch when its summary confirmation is cancelled', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const aiProvider = catalogAIProvider('cancelled-ai-provider', { display_name: 'Cancelled AI Provider' });
    const confirm = vi.spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = requestPath(input);
      calls.push(`${init?.method || 'GET'} ${path}`);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders: [aiProvider] });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions') {
        return jsonResponse({ code: 0, checked_at: 10, aiProviders: [versionInfo('cancelled-ai-provider')] });
      }
      if (path === '/api/v1/ai-provider/versions?force=1') {
        return jsonResponse({ code: 0, checked_at: 11, aiProviders: [] });
      }
      if (path === '/api/v1/ai-provider/cancelled-ai-provider/upgrade') {
        return jsonResponse({ code: 0, result: installResult('cancelled-ai-provider') });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    await user.click(updateAll);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(calls.some((call) => call.includes('/upgrade'))).toBe(false);
    expect(calls).not.toContain('GET /api/v1/ai-provider/versions?force=1');
    expect(screen.queryByTestId('ai-provider-batch-upgrade-progress')).not.toBeInTheDocument();
    expect(updateAll).toBeEnabled();

    await user.click(updateAll);
    expect(await screen.findByText(/Cancelled AI Provider · Upgraded and validated/)).toBeInTheDocument();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(calls).toContain('POST /api/v1/ai-provider/cancelled-ai-provider/upgrade');
    expect(calls.filter((call) => call === 'GET /api/v1/ai-provider/versions?force=1')).toHaveLength(1);
  });

  it('allows only one batch to start when the action is triggered twice in one run loop', async () => {
    const upgradeRequest = deferred<Response>();
    const aiProvider = catalogAIProvider('double-trigger-ai-provider', { display_name: 'Double Trigger AI Provider' });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const upgradeCalls: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders: [aiProvider] });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        return jsonResponse({ code: 0, checked_at: 10, aiProviders: [versionInfo('double-trigger-ai-provider')] });
      }
      if (path === '/api/v1/ai-provider/double-trigger-ai-provider/upgrade') {
        upgradeCalls.push(path);
        return upgradeRequest.promise;
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    expandAIProviderCard('Double Trigger AI Provider');

    act(() => {
      updateAll.click();
      updateAll.click();
    });

    await waitFor(() => expect(upgradeCalls).toHaveLength(1));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updateAll).toBeDisabled();
    expect(updateAll).toHaveClass('ai-provider-upgrade-all-btn');
    expect(screen.getByTestId('ai-provider-upgrade-button')).toBeDisabled();
    expect(screen.getByTestId('ai-provider-upgrade-button')).toHaveClass('ai-provider-upgrade-btn');
    await act(async () => {
      upgradeRequest.resolve(jsonResponse({ code: 0, result: installResult('double-trigger-ai-provider') }));
    });
    await waitFor(() => expect(screen.queryByTestId('ai-provider-batch-upgrade-progress')).not.toBeInTheDocument());
  });

  it('keeps request context for a transport error, continues, and stops remaining work on 409', async () => {
    const user = userEvent.setup();
    const upgradeCalls: string[] = [];
    const forcedVersionRefreshes: string[] = [];
    const aiProviders = [
      catalogAIProvider('network-ai-provider', { display_name: 'Network AI Provider' }),
      catalogAIProvider('busy-ai-provider', { display_name: 'Busy AI Provider' }),
      catalogAIProvider('skipped-ai-provider', { display_name: 'Skipped AI Provider' }),
    ];
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        if (path.endsWith('?force=1')) forcedVersionRefreshes.push(path);
        return jsonResponse({
          code: 0,
          checked_at: 10,
          aiProviders: aiProviders.map((aiProvider) => versionInfo(aiProvider.ai_provider_id)),
        });
      }
      if (path.endsWith('/upgrade')) {
        upgradeCalls.push(path);
        if (path.includes('network-ai-provider')) throw new Error('network link failed in full detail');
        if (path.includes('busy-ai-provider')) {
          return jsonResponse({ code: -1, msg: 'another AI Provider install is already in progress' }, { status: 409 });
        }
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    await user.click(await screen.findByTestId('ai-provider-upgrade-all-button'));

    expect(await screen.findByText(/POST \/api\/v1\/ai-provider\/network-ai-provider\/upgrade[\s\S]*network link failed in full detail/)).toBeInTheDocument();
    expect(await screen.findByText(/POST \/api\/v1\/ai-provider\/busy-ai-provider\/upgrade[\s\S]*HTTP 409[\s\S]*another AI Provider install is already in progress/)).toBeInTheDocument();
    expect(upgradeCalls).toEqual([
      '/api/v1/ai-provider/network-ai-provider/upgrade',
      '/api/v1/ai-provider/busy-ai-provider/upgrade',
    ]);
    expect(upgradeCalls).not.toContain('/api/v1/ai-provider/skipped-ai-provider/upgrade');
    await waitFor(() => expect(screen.queryByTestId('ai-provider-batch-upgrade-progress')).not.toBeInTheDocument());
    expect(forcedVersionRefreshes).toHaveLength(1);
  });

  it('retains complete errors for malformed successful responses without rendering invalid results', async () => {
    const user = userEvent.setup();
    const upgradeCalls: string[] = [];
    const aiProviders = [
      catalogAIProvider('missing-result-ai-provider', { display_name: 'Missing Result AI Provider' }),
      catalogAIProvider('invalid-steps-ai-provider', { display_name: 'Invalid Steps AI Provider' }),
      catalogAIProvider('invalid-installed-ai-provider', { display_name: 'Invalid Installed AI Provider' }),
      catalogAIProvider('empty-ai-provider-id-result', { display_name: 'Empty AI Provider ID Result' }),
      catalogAIProvider('wrong-ai-provider-id', { display_name: 'Wrong AI Provider ID' }),
      catalogAIProvider('invalid-step-fields', { display_name: 'Invalid Step Fields' }),
      catalogAIProvider('invalid-step-error', { display_name: 'Invalid Step Error' }),
      catalogAIProvider('invalid-install-error', { display_name: 'Invalid Install Error' }),
      catalogAIProvider('invalid-validation', { display_name: 'Invalid Validation' }),
    ];
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        return jsonResponse({
          code: 0,
          checked_at: 10,
          aiProviders: aiProviders.map((aiProvider) => versionInfo(aiProvider.ai_provider_id)),
        });
      }
      if (path.endsWith('/upgrade')) upgradeCalls.push(path);
      if (path.includes('missing-result-ai-provider')) {
        return jsonResponse({ code: 0, diagnostic: 'missing-result-full-response' });
      }
      if (path.includes('invalid-steps-ai-provider')) {
        return jsonResponse({
          code: 0,
          result: {
            ai_provider_id: 'invalid-steps-ai-provider',
            steps: 'not-an-array',
            installed: true,
            diagnostic: 'invalid-steps-full-response',
          },
        });
      }
      if (path.includes('invalid-installed-ai-provider')) {
        return jsonResponse({
          code: 0,
          result: {
            ai_provider_id: 'invalid-installed-ai-provider',
            steps: [],
            installed: 'yes',
            diagnostic: 'invalid-installed-full-response',
          },
        });
      }
      if (path.includes('empty-ai-provider-id-result')) {
        return jsonResponse({
          code: 0,
          result: installResult('   ', { diagnostic: 'empty-ai-provider-id-full-response' }),
        });
      }
      if (path.includes('wrong-ai-provider-id')) {
        return jsonResponse({
          code: 0,
          result: installResult('different-ai-provider', { diagnostic: 'wrong-ai-provider-full-response' }),
        });
      }
      if (path.includes('invalid-step-error')) {
        return jsonResponse({
          code: 0,
          result: installResult('invalid-step-error', {
            steps: [{
              display: 'upgrade invalid-step-error',
              stdout: '',
              stderr: '',
              exit_code: 0,
              timed_out: false,
              duration_ms: 25,
              error: null,
            }],
            diagnostic: 'invalid-step-error-full-response',
          }),
        });
      }
      if (path.includes('invalid-step-fields')) {
        return jsonResponse({
          code: 0,
          result: installResult('invalid-step-fields', {
            steps: [{
              display: 'upgrade invalid-step-fields',
              stdout: '',
              stderr: '',
              exit_code: 'zero',
              timed_out: false,
              duration_ms: 25,
              error: null,
            }],
            diagnostic: 'invalid-step-fields-full-response',
          }),
        });
      }
      if (path.includes('invalid-install-error')) {
        return jsonResponse({
          code: 0,
          result: installResult('invalid-install-error', {
            install_error: null,
            diagnostic: 'invalid-install-error-full-response',
          }),
        });
      }
      if (path.includes('invalid-validation')) {
        return jsonResponse({
          code: 0,
          result: installResult('invalid-validation', {
            validation: { ok: 'yes', error: null },
            diagnostic: 'invalid-validation-full-response',
          }),
        });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    await user.click(updateAll);

    await waitFor(() => expect(screen.getAllByTestId('ai-provider-install-request-feedback')).toHaveLength(9));
    const errorText = screen.getAllByTestId('ai-provider-install-request-feedback')
      .map((feedback) => feedback.textContent)
      .join('\n');
    expect(errorText).toContain('Invalid response shape: upgrade result must be an object');
    expect(errorText).toContain('missing-result-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.steps must be an array');
    expect(errorText).toContain('invalid-steps-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.installed must be a boolean');
    expect(errorText).toContain('invalid-installed-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.ai_provider_id must be a non-empty string');
    expect(errorText).toContain('empty-ai-provider-id-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.ai_provider_id must equal "wrong-ai-provider-id"');
    expect(errorText).toContain('wrong-ai-provider-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.steps contain invalid fields');
    expect(errorText).toContain('invalid-step-fields-full-response');
    expect(errorText).toContain('invalid-step-error-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.install_error must be a string when present');
    expect(errorText).toContain('invalid-install-error-full-response');
    expect(errorText).toContain('Invalid response shape: upgrade result.validation has an invalid shape');
    expect(errorText).toContain('invalid-validation-full-response');
    expect(errorText).toContain('POST /api/v1/ai-provider/invalid-validation/upgrade');
    expect(screen.queryByText(/Upgraded and validated/)).not.toBeInTheDocument();
    expect(upgradeCalls).toEqual([
      '/api/v1/ai-provider/missing-result-ai-provider/upgrade',
      '/api/v1/ai-provider/invalid-steps-ai-provider/upgrade',
      '/api/v1/ai-provider/invalid-installed-ai-provider/upgrade',
      '/api/v1/ai-provider/empty-ai-provider-id-result/upgrade',
      '/api/v1/ai-provider/wrong-ai-provider-id/upgrade',
      '/api/v1/ai-provider/invalid-step-fields/upgrade',
      '/api/v1/ai-provider/invalid-step-error/upgrade',
      '/api/v1/ai-provider/invalid-install-error/upgrade',
      '/api/v1/ai-provider/invalid-validation/upgrade',
    ]);
  });

  it('clears stale update candidates when the forced refresh after a batch fails', async () => {
    const user = userEvent.setup();
    const aiProvider = catalogAIProvider('stale-ai-provider', { display_name: 'Stale AI Provider' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders: [aiProvider] });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions') {
        return jsonResponse({ code: 0, checked_at: 10, aiProviders: [versionInfo('stale-ai-provider')] });
      }
      if (path === '/api/v1/ai-provider/stale-ai-provider/upgrade') {
        return jsonResponse({ code: 0, result: installResult('stale-ai-provider') });
      }
      if (path === '/api/v1/ai-provider/versions?force=1') {
        return jsonResponse(
          { code: -1, msg: 'forced version refresh failed with full detail' },
          { status: 500 },
        );
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    await user.click(updateAll);

    expect(await screen.findByText(/GET \/api\/v1\/ai-provider\/versions\?force=1[\s\S]*HTTP 500[\s\S]*forced version refresh failed with full detail/)).toBeInTheDocument();
    await waitFor(() => expect(updateAll).toBeDisabled());
    expect(screen.queryByTestId('ai-provider-upgrade-button')).not.toBeInTheDocument();
    expect(screen.queryByText('1 AI Provider update available')).not.toBeInTheDocument();
  });

  it('keeps completed results and request errors visible when the final catalog refresh fails', async () => {
    const user = userEvent.setup();
    const aiProviders = [
      catalogAIProvider('result-ai-provider', { display_name: 'Result AI Provider' }),
      catalogAIProvider('error-ai-provider', { display_name: 'Error AI Provider' }),
    ];
    let catalogLoads = 0;
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') {
        catalogLoads += 1;
        if (catalogLoads === 1) return jsonResponse({ code: 0, aiProviders });
        throw new Error('catalog connection failed after upgrades');
      }
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        return jsonResponse({ code: 0, checked_at: 10, aiProviders: aiProviders.map((aiProvider) => versionInfo(aiProvider.ai_provider_id)) });
      }
      if (path === '/api/v1/ai-provider/result-ai-provider/upgrade') {
        return jsonResponse({ code: 0, result: installResult('result-ai-provider') });
      }
      if (path === '/api/v1/ai-provider/error-ai-provider/upgrade') {
        throw new Error('upgrade transport error remains visible');
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    await user.click(updateAll);

    expect(await screen.findByText(/Result AI Provider · Upgraded and validated/)).toBeInTheDocument();
    expect(await screen.findByText(/POST \/api\/v1\/ai-provider\/error-ai-provider\/upgrade[\s\S]*upgrade transport error remains visible/)).toBeInTheDocument();
    expect(await screen.findByText(/GET \/api\/v1\/ai-provider\/catalog[\s\S]*catalog connection failed after upgrades/)).toBeInTheDocument();
    expect(screen.getByText(/Result AI Provider · Upgraded and validated/)).toBeInTheDocument();
    expect(screen.getByText(/upgrade transport error remains visible/)).toBeInTheDocument();
  });

  it('keeps custom forms and upgrade controls mutually exclusive', async () => {
    const user = userEvent.setup();
    const upgradeRequest = deferred<Response>();
    const builtIn = catalogAIProvider('upgrade-ai-provider', { display_name: 'Upgrade AI Provider' });
    const custom = catalogAIProvider('custom-ai-provider', {
      source: 'custom',
      display_name: 'Custom AI Provider',
      auto_installable: false,
      auto_uninstallable: false,
    });
    const aiProviders = [builtIn, custom];
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        return jsonResponse({ code: 0, checked_at: 10, aiProviders: [versionInfo('upgrade-ai-provider')] });
      }
      if (path === '/api/v1/ai-provider/upgrade-ai-provider/upgrade') return upgradeRequest.promise;
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    const updateAll = await screen.findByTestId('ai-provider-upgrade-all-button');
    await waitFor(() => expect(updateAll).toBeEnabled());
    expandAIProviderCard('Upgrade AI Provider');
    expandAIProviderCard('Custom AI Provider');

    await user.click(screen.getByTestId('ai-provider-add-button'));
    expect(screen.getByTestId('ai-provider-custom-save-button')).toBeEnabled();
    expect(updateAll).toBeDisabled();
    expect(screen.getByTestId('ai-provider-upgrade-button')).toBeDisabled();
    expect(screen.getByTestId('ai-provider-uninstall-button')).toBeDisabled();
    await user.click(updateAll);
    expect(confirm).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(updateAll);

    expect(await screen.findByTestId('ai-provider-batch-upgrade-progress')).toBeInTheDocument();
    expect(screen.getByTestId('ai-provider-add-button')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();

    upgradeRequest.resolve(jsonResponse({ code: 0, result: installResult('upgrade-ai-provider') }));
    await waitFor(() => expect(screen.queryByTestId('ai-provider-batch-upgrade-progress')).not.toBeInTheDocument());
  });

  it('refreshes single upgrades after every outcome and replaces stale results before a retry', async () => {
    const user = userEvent.setup();
    const aiProvider = catalogAIProvider('single-ai-provider', { display_name: 'Single AI Provider' });
    let catalogLoads = 0;
    let versionLoads = 0;
    let upgradeCalls = 0;
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') {
        catalogLoads += 1;
        return jsonResponse({ code: 0, aiProviders: [aiProvider] });
      }
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions' || path === '/api/v1/ai-provider/versions?force=1') {
        versionLoads += 1;
        return jsonResponse({ code: 0, checked_at: versionLoads, aiProviders: [versionInfo('single-ai-provider')] });
      }
      if (path === '/api/v1/ai-provider/single-ai-provider/upgrade') {
        upgradeCalls += 1;
        if (upgradeCalls === 1) {
          return jsonResponse({ code: 0, result: installResult('single-ai-provider') });
        }
        throw new Error('response connection lost after server completion');
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);
    await screen.findByText('Single AI Provider', { selector: '.ai-provider-install-name' });
    const upgradeButton = within(expandAIProviderCard('Single AI Provider')).getByTestId('ai-provider-upgrade-button');
    await user.click(upgradeButton);
    expect(await screen.findByText(/Single AI Provider · Upgraded and validated/)).toBeInTheDocument();
    await waitFor(() => {
      expect(catalogLoads).toBe(2);
      expect(versionLoads).toBe(2);
    });

    await user.click(upgradeButton);
    const feedback = await screen.findByTestId('ai-provider-install-request-feedback');
    expect(feedback).toHaveTextContent('response connection lost after server completion');
    expect(screen.queryByText(/Single AI Provider · Upgraded and validated/)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(catalogLoads).toBe(3);
      expect(versionLoads).toBe(3);
    });

    const retry = within(feedback).getByRole('button', { name: 'Try again' });
    expect(retry).toBeEnabled();
    await user.click(screen.getByTestId('ai-provider-add-button'));
    expect(retry).toBeDisabled();
  });

  it('rejects malformed catalog entries with request context and the complete response body', async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') {
        return jsonResponse({ code: 0, aiProviders: [{ ai_provider_id: 'broken-catalog-ai-provider' }], diagnostic: 'catalog-shape-full-response' });
      }
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions') return jsonResponse({ code: 0, checked_at: 10, aiProviders: [] });
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);

    const error = await screen.findByText((content) => (
      content.includes('GET /api/v1/ai-provider/catalog')
        && content.includes('Invalid response shape')
        && content.includes('catalog-shape-full-response')
    ));
    expect(error).toBeInTheDocument();
    expect(screen.queryByTestId('ai-provider-install-card')).not.toBeInTheDocument();
  });

  it('rejects malformed version entries without crashing the rendered catalog', async () => {
    const aiProvider = catalogAIProvider('safe-ai-provider', { display_name: 'Safe AI Provider' });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = requestPath(input);
      if (path === '/api/v1/ai-provider/catalog') return jsonResponse({ code: 0, aiProviders: [aiProvider] });
      if (path === '/api/v1/ai-provider/catalog/deleted') return jsonResponse({ code: 0, aiProviders: [] });
      if (path === '/api/v1/ai-provider/versions') {
        return jsonResponse({
          code: 0,
          checked_at: 10,
          aiProviders: [{ ai_provider_id: 'safe-ai-provider', update_available: true, upgrade_supported: true }],
          diagnostic: 'version-shape-full-response',
        });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    });

    render(<AIProviderInstallSettings />);

    expect(await screen.findByText('Safe AI Provider')).toBeInTheDocument();
    expect(await screen.findByText((content) => (
      content.includes('GET /api/v1/ai-provider/versions')
        && content.includes('Invalid response shape')
        && content.includes('version-shape-full-response')
    ))).toBeInTheDocument();
    expect(screen.queryByTestId('ai-provider-upgrade-button')).not.toBeInTheDocument();
  });
});
