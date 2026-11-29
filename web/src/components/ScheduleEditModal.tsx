import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentInfo, ScheduleInfo, WorkspaceInfo } from '../types';
import { resolveAgentDefaults } from '../utils/agentPrefs';
import { timerFetch } from '../utils/timers';
import { AgentPicker, ModelPicker } from './AgentModelPicker';
import { TimerDialog } from './TimerDialog';
import { TimerConfiguration } from './TimerPresentation';

export interface TimerOptions {
  workspaces: WorkspaceInfo[];
  workflows: { id: string; name: string }[];
  agents: AgentInfo[];
}

interface TimerAgentSelection {
  agentId: string;
  modelId: string;
}

const TIMER_AGENT_SELECTION_KEY = 'quartet:timers:lastAgentSelection';

function readLastAgentSelection(): TimerAgentSelection {
  try {
    const stored = localStorage.getItem(TIMER_AGENT_SELECTION_KEY);
    const selection = stored ? JSON.parse(stored) as Partial<TimerAgentSelection> | null : null;
    if (typeof selection?.agentId === 'string' && typeof selection.modelId === 'string') {
      return { agentId: selection.agentId, modelId: selection.modelId };
    }
  } catch { /* Ignore unavailable storage and invalid preferences. */ }
  return { agentId: '', modelId: '' };
}

function rememberAgentSelection(selection: TimerAgentSelection) {
  try {
    localStorage.setItem(TIMER_AGENT_SELECTION_KEY, JSON.stringify(selection));
  } catch { /* The current form selection remains usable. */ }
}

function localInputDate(value?: string, zone?: string) {
  if (!value) return '';
  const formatter = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZone: zone && zone !== 'Local' ? zone : undefined,
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(value)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

const repeatPresets = [
  ['0 * * * *', 'cron.presets.everyHour'],
  ['0 9 * * *', 'cron.presets.everyDay9'],
  ['0 9 * * 1', 'cron.presets.everyMonday9'],
] as const;

interface Props {
  schedule: ScheduleInfo | null;
  options: TimerOptions;
  optionsError: string;
  permissions: string[];
  onSave: (schedule: ScheduleInfo) => void;
  onClose: () => void;
}

export function ScheduleEditModal({ schedule, options, optionsError, permissions, onSave, onClose }: Props) {
  const { t } = useTranslation();
  const [kind, setKind] = useState(schedule?.kind ?? 'graph');
  const [name, setName] = useState(schedule?.name ?? '');
  const [workflow, setWorkflow] = useState(schedule?.graphWorkflowId ?? '');
  const [prompt, setPrompt] = useState(schedule?.prompt ?? '');
  const [workspace, setWorkspace] = useState(schedule?.workspaceId ?? '');
  const [workdir, setWorkdir] = useState(schedule?.workdir ?? '');
  const [selection, setSelection] = useState(() => schedule
    ? { agentId: schedule.agentId ?? '', modelId: schedule.modelId ?? '' }
    : readLastAgentSelection());
  const [single, setSingle] = useState(Boolean(schedule?.runAt));
  const [cron, setCron] = useState(schedule?.cronExpr || '0 9 * * *');
  const [customCron, setCustomCron] = useState(Boolean(schedule?.cronExpr && !repeatPresets.some(([rule]) => rule === schedule.cronExpr)));
  const [runAt, setRunAt] = useState(() => localInputDate(schedule?.runAt, schedule?.timeZone));
  const [zone, setZone] = useState(schedule?.timeZone ?? '');
  const [endDate, setEndDate] = useState(schedule?.endDate ?? '');
  const [maxRuns, setMaxRuns] = useState(schedule?.maxRuns ?? 0);
  const [maxConcurrent, setMaxConcurrent] = useState(schedule?.maxConcurrent ?? 1);
  const [timeout, setTimeout] = useState(schedule?.timeout ?? 0);
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<{ preview: ScheduleInfo; body: object; path: string } | null>(null);
  const canEnable = permissions.includes(kind === 'prompt' ? 'job.execute' : 'workflow.execute');
  const agents = options.agents.filter(agent =>
    agent.available !== false && agent.models?.availableModels?.length);
  // Keep the saved target when editing a timer whose Agent or model is no longer listed.
  const selectedAgent = agents.find(agent => agent.agent_id === selection.agentId)
    ?? (schedule && selection.agentId ? undefined : agents[0]);
  const agentId = selectedAgent?.agent_id ?? (schedule ? selection.agentId : '');
  const models = selectedAgent?.models?.availableModels ?? [];
  const preferredModelId = selection.agentId === agentId ? selection.modelId : '';
  const defaultModelId = selectedAgent && resolveAgentDefaults(selectedAgent, { default_model_id: preferredModelId }).modelId;
  const modelId = (schedule && preferredModelId) || defaultModelId || '';
  const availableWorkflow = options.workflows.some(item => item.id === workflow);
  const availableWorkspace = options.workspaces.some(item => item.id === workspace);

  const updateSelection = (next: TimerAgentSelection) => {
    setSelection(next);
    if (!schedule) rememberAgentSelection(next);
  };

  const selectAgent = (id: string) => {
    const nextAgent = agents.find(agent => agent.agent_id === id);
    if (!nextAgent) return;
    const nextModelId = id === agentId ? modelId : resolveAgentDefaults(nextAgent).modelId ?? '';
    updateSelection({ agentId: id, modelId: nextModelId });
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!confirmation && kind === 'prompt' && (!agentId || !modelId)) {
      setError(t('timers.agentModelUnavailable'));
      return;
    }
    setBusy(true);
    setError('');
    const base = '/api/v1/schedule';
    const path = schedule ? `${base}/${schedule.id}` : `${base}/create`;
    const starts = enabled && (canEnable || Boolean(schedule?.enabled));
    const body = {
      name, kind, graphWorkflowId: workflow, prompt, workspaceId: workspace, workdir,
      ...(kind === 'prompt' && { agentId, modelId }),
      cronExpr: single ? '' : cron,
      runAt: single ? (schedule?.runAt && runAt === localInputDate(schedule.runAt, schedule.timeZone) && zone === schedule.timeZone ? schedule.runAt : runAt) : '',
      timeZone: zone, endDate: single ? '' : endDate, maxRuns: single ? 0 : maxRuns,
      maxConcurrent, timeout, enabled: schedule?.enabled && !canEnable ? undefined : starts,
    };
    try {
      if (!confirmation && starts && canEnable) {
        const preview = await timerFetch<ScheduleInfo>(schedule ? `${path}/preview` : `${base}/preview`, 'POST', body);
        setConfirmation({ preview, body, path });
        return;
      }
      const requestPath = confirmation?.path ?? path;
      const request = confirmation ? { ...confirmation.body, expectedApproval: confirmation.preview.approvalPreview } : body;
      const saved = schedule
        ? await timerFetch<ScheduleInfo>(requestPath, 'PUT', request)
        : (await timerFetch<{ schedule: ScheduleInfo }>(requestPath, 'POST', request)).schedule;
      if (!schedule && kind === 'prompt' && saved.agentId && saved.modelId) {
        rememberAgentSelection({ agentId: saved.agentId, modelId: saved.modelId });
      }
      onSave(saved);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const preview = confirmation?.preview;

  return (
    <TimerDialog
      title={t(preview ? 'timers.confirm' : schedule ? 'timers.editTimer' : 'timers.add')}
      busy={busy}
      onClose={onClose}
      onSubmit={save}
      actions={
        <>
          {!preview && (
            <label className="timer-enable">
              <input type="checkbox" checked={canEnable ? enabled : Boolean(schedule?.enabled)} disabled={busy || !canEnable} onChange={event => setEnabled(event.target.checked)} />
              {t('timers.enabled')}
            </label>
          )}
          <div className="timer-editor-actions">
            {preview ? (
              <button type="button" className="timer-button" onClick={() => { setError(''); setConfirmation(null); }} disabled={busy}>{t('timers.edit')}</button>
            ) : (
              <button type="button" className="timer-button" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
            )}
            <button className="timer-button timer-button-primary" type="submit" disabled={busy}>
              {t(busy ? 'common.saving' : preview ? 'timers.confirmEnable' : 'timers.save')}
            </button>
          </div>
        </>
      }
    >
      {error && <pre role="alert" className="timer-feedback timer-feedback-error">{error}</pre>}
      {optionsError && <pre role="alert" className="timer-feedback timer-feedback-error" data-testid="schedule-graph-workflow-warnings">{optionsError}</pre>}
      {preview ? (
        <>
          <h3 className="timer-preview-title">{preview.name}</h3>
          <TimerConfiguration
            timer={preview}
            workspaceName={options.workspaces.find(item => item.id === preview.workspaceId)?.title}
            workflowName={options.workflows.find(item => item.id === preview.graphWorkflowId)?.name}
          />
        </>
      ) : (
        <div className="timer-editor-sections">
          <fieldset className="timer-form-section" disabled={busy}>
            <legend>{t('timers.taskSettings')}</legend>
            <div className="timer-fields">
              <label>
                {t('timers.name')}
                <input className="timer-control" required value={name} onChange={event => setName(event.target.value)} />
              </label>
              <label>
                {t('timers.kind')}
                <select className="timer-control" value={kind} onChange={event => setKind(event.target.value as 'graph' | 'prompt')}>
                  <option value="graph">{t('timers.graph')}</option>
                  <option value="prompt">{t('timers.prompt')}</option>
                </select>
              </label>
              {kind === 'graph' ? (
                <label className="timer-field-wide">
                  {t('timers.graph')}
                  <select className="timer-control" required value={workflow} onChange={event => setWorkflow(event.target.value)}>
                    <option value="">{t('timers.selectWorkflow')}</option>
                    {workflow && !availableWorkflow && <option value={workflow}>{workflow}</option>}
                    {options.workflows.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
              ) : (
                <label className="timer-field-wide">
                  {t('timers.prompt')}
                  <textarea className="timer-control" required rows={3} value={prompt} onChange={event => setPrompt(event.target.value)} />
                </label>
              )}
            </div>
          </fieldset>

          <fieldset className="timer-form-section" disabled={busy}>
            <legend>{t('timers.environment')}</legend>
            <div className="timer-fields">
              <label>
                {t('timers.workspace')}
                <select className="timer-control" value={workspace} onChange={event => { setWorkspace(event.target.value); setWorkdir(''); }}>
                  <option value="">{t('timers.backendDefault')}</option>
                  {workspace && !availableWorkspace && <option value={workspace}>{workspace}</option>}
                  {options.workspaces.map(item => <option key={item.id} value={item.id}>{item.title || item.id}</option>)}
                </select>
              </label>
              <label>
                {t('timers.workdir')}
                <input className="timer-control" value={workdir} onChange={event => setWorkdir(event.target.value)} placeholder={t('timers.workspaceDefaults')} />
              </label>
              {kind === 'prompt' && (
                <div className="timer-picker-fields timer-field-wide">
                  <div className="timer-picker-field">
                    <span>{t('timers.agent')}</span>
                    <AgentPicker
                      label={t('sidebar.selectAgent')}
                      value={agentId}
                      agents={agents}
                      disabled={busy}
                      onChange={selectAgent}
                    />
                  </div>
                  <div className="timer-picker-field">
                    <span>{t('timers.model')}</span>
                    <ModelPicker
                      label={t('chat.selectModel')}
                      value={modelId}
                      models={models}
                      disabled={busy}
                      onChange={id => updateSelection({ agentId, modelId: id })}
                    />
                  </div>
                </div>
              )}
            </div>
          </fieldset>

          <fieldset className="timer-form-section" disabled={busy}>
            <legend>{t('timers.plan')}</legend>
            <div className="timer-fields">
              <label>
                {t('timers.scheduleType')}
                <select className="timer-control" value={single ? 'single' : 'repeat'} onChange={event => setSingle(event.target.value === 'single')}>
                  <option value="repeat">{t('timers.repeat')}</option>
                  <option value="single">{t('timers.single')}</option>
                </select>
              </label>
              {single ? (
                <label>
                  {t('timers.runAt')}
                  <input className="timer-control" type="datetime-local" required value={runAt} onChange={event => setRunAt(event.target.value)} />
                </label>
              ) : (
                <label>
                  {t('timers.frequency')}
                  <select className="timer-control" value={customCron ? '' : cron} onChange={event => {
                    setCustomCron(!event.target.value);
                    if (event.target.value) setCron(event.target.value);
                  }}>
                    {repeatPresets.map(([rule, label]) => <option key={rule} value={rule}>{t(label)}</option>)}
                    <option value="">{t('cron.tabs.custom')}</option>
                  </select>
                </label>
              )}
              {!single && customCron && (
                <label className="timer-field-wide">
                  {t('timers.cron')}
                  <input className="timer-control timer-code-input" required value={cron} onChange={event => setCron(event.target.value)} placeholder="0 9 * * *" spellCheck={false} />
                </label>
              )}
              <label>
                {t('timers.zone')}
                <input className="timer-control" value={zone} onChange={event => setZone(event.target.value)} placeholder={t('timers.backendDefault')} />
              </label>
              {!single && (
                <label>
                  {t('timers.endDate')}
                  <input className="timer-control" type="date" value={endDate} onChange={event => setEndDate(event.target.value)} />
                </label>
              )}
            </div>
          </fieldset>

          <fieldset className="timer-form-section" disabled={busy}>
            <legend>{t('timers.limits')}</legend>
            <div className="timer-fields timer-limit-fields">
              {!single && (
                <label>
                  {t('timers.maxRuns')}
                  <input className="timer-control" type="number" min="0" value={maxRuns} onChange={event => setMaxRuns(event.target.valueAsNumber || 0)} />
                </label>
              )}
              <label>
                {t('timers.concurrent')}
                <input className="timer-control" type="number" min="1" value={maxConcurrent} onChange={event => setMaxConcurrent(event.target.valueAsNumber || 1)} />
              </label>
              {kind === 'prompt' && (
                <label>
                  {t('timers.timeout')}
                  <input className="timer-control" type="number" min="0" value={timeout} onChange={event => setTimeout(event.target.valueAsNumber || 0)} />
                </label>
              )}
            </div>
          </fieldset>
        </div>
      )}
    </TimerDialog>
  );
}
