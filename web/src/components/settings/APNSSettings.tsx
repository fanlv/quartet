import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeAPNSKey, loadAPNSSettings, testAPNSKey, uploadAPNSKey } from '../../api/apns';
import type { APNSDeviceRegistration, APNSKeyMetadata, APNSKeyStatus, APNSSettingsStatus } from '../../api/apns';
import { FormDialog } from '../FormDialog';
import { RefreshButton } from '../RefreshButton';
import './APNSSettings.css';

const copy = 'settings.apns';

interface UploadForm {
  metadata: APNSKeyMetadata;
  file?: File;
}

function deviceAccount(device: APNSDeviceRegistration) {
  const username = device.username || device.userId;
  return device.displayName && device.displayName !== username ? `${device.displayName} (${username})` : username;
}

export function APNSSettings() {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<APNSSettingsStatus>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [upload, setUpload] = useState<UploadForm>();
  const [deletion, setDeletion] = useState<APNSKeyStatus>();
  const request = useRef<AbortController | null>(null);

  const run = useCallback(async <T,>(action: (signal: AbortSignal) => Promise<T>, complete: (value: T) => void) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const value = await action(controller.signal);
      if (!controller.signal.aborted) complete(value);
    } catch (cause) {
      if (!controller.signal.aborted) setError(String(cause));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    void run(loadAPNSSettings, setStatus);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [run]);

  const startUpload = () => {
    const current = status?.keys.find((key) => key.enabled) ?? status?.keys[0];
    setError('');
    setUpload({
      metadata: {
        teamId: current?.teamId ?? '',
        bundleId: current?.bundleId ?? '',
        environment: current?.environment === 'production' ? 'production' : 'development',
        keyId: '',
      },
    });
  };

  const updateMetadata = (changes: Partial<APNSKeyMetadata>) => {
    setUpload(current => current && { ...current, metadata: { ...current.metadata, ...changes } });
  };

  const selectKeyFile = (file: File | undefined) => {
    setError('');
    setUpload(current => {
      if (!current) return current;
      const keyId = file?.name.match(/^AuthKey_([A-Z0-9]{10})\.p8$/i)?.[1].toUpperCase();
      return { file, metadata: { ...current.metadata, keyId: keyId ?? current.metadata.keyId } };
    });
  };

  const closeDialog = () => {
    setUpload(undefined);
    setDeletion(undefined);
    setError('');
  };

  const changeKey = (keyId: string, action: 'enable' | 'disable' | 'delete') => {
    void run(signal => changeAPNSKey(keyId, action, signal), next => {
      setStatus(next);
      setDeletion(undefined);
    });
  };

  const sendTest = (keyId: string) => {
    void run(signal => testAPNSKey(keyId, signal), lastResult => {
      setStatus(current => current && { ...current, lastResult });
    });
  };

  const last = status?.lastResult;
  const visibleError = error && <pre className="apns-error" role="alert">{error}</pre>;
  return (
    <section className="settings-section apns-settings" aria-busy={busy}>
      <div className="apns-header">
        <div>
          <h3 className="settings-section-title">{t('settings.tabs.apns')}</h3>
          <p className="apns-availability" data-available={status?.available || undefined}>
            {status ? t(`${copy}.${status.available ? 'available' : 'unavailable'}`) : busy ? t('common.loading') : null}
          </p>
        </div>
        <div className="apns-actions">
          <RefreshButton label={t(`${copy}.refresh`)} showLabel disabled={busy}
            onClick={() => { void run(loadAPNSSettings, setStatus); }} />
          <button type="button" className="timer-button timer-button-primary" disabled={busy || !status}
            onClick={startUpload}>{t(`${copy}.upload`)}</button>
        </div>
      </div>
      {!upload && !deletion && visibleError}
      {status?.configurationError && <pre className="apns-error" role="alert">{status.configurationError}</pre>}
      {status && (status.keys.length ? <ul className="apns-list">
        {status.keys.map(key => (
          <li className="apns-card" key={key.keyId}>
            <div className="apns-card-heading">
              <code>{key.keyId || '—'}</code>
              <span className="apns-key-state" data-active={key.enabled || undefined}>
                {t(`${copy}.${key.enabled ? 'enabled' : 'standby'}`)}
              </span>
              {key.external && <span className="apns-key-state">{t(`${copy}.external`)}</span>}
            </div>
            <dl className="apns-details">
              <div><dt>{t(`${copy}.teamId`)}</dt><dd>{key.teamId || '—'}</dd></div>
              <div><dt>{t(`${copy}.bundleId`)}</dt><dd>{key.bundleId || '—'}</dd></div>
              <div><dt>{t(`${copy}.environment`)}</dt><dd>{t(`${copy}.${key.environment}`, { defaultValue: key.environment || '—' })}</dd></div>
            </dl>
            <div className="apns-actions">
              {(!key.enabled || !status.available) && <button type="button" className="timer-button" disabled={busy || !key.keyId}
                onClick={() => changeKey(key.keyId, 'enable')}>{t(`${copy}.enable`)}</button>}
              {key.enabled && <button type="button" className="timer-button" disabled={busy || !key.keyId}
                onClick={() => changeKey(key.keyId, 'disable')}>{t(`${copy}.disable`)}</button>}
              <button type="button" className="timer-button" disabled={busy || !key.keyId} title={t(`${copy}.testHelp`)}
                onClick={() => sendTest(key.keyId)}>{t(`${copy}.sendTest`)}</button>
              <button type="button" className="timer-button timer-button-danger" disabled={busy || !key.keyId}
                onClick={() => { setError(''); setDeletion(key); }}>
                {t(`${copy}.${key.external ? 'removeConfiguration' : 'deleteKey'}`)}
              </button>
            </div>
          </li>
        ))}
      </ul> : <p className="apns-empty">{t(`${copy}.empty`)}</p>)}
      {status?.devices && <div className="apns-devices">
        <h4>{t(`${copy}.registeredDevices`)}</h4>
        {status.devices.length > 0 ? <ul className="apns-list">
          {status.devices.map(device => (
            <li className="apns-card" key={device.id}>
              <strong className="apns-card-heading">{device.deviceModel || t(`${copy}.iosDevice`)}</strong>
              <dl className="apns-details">
                <div><dt>{t(`${copy}.deviceAccount`)}</dt><dd>{deviceAccount(device)}</dd></div>
                <div><dt>{t(`${copy}.bundleId`)}</dt><dd>{device.bundleId}</dd></div>
                <div><dt>{t(`${copy}.environment`)}</dt><dd>{t(`${copy}.${device.environment}`, { defaultValue: device.environment })}</dd></div>
                <div>
                  <dt>{t(`${copy}.lastRegistration`)}</dt>
                  <dd><time dateTime={device.updatedAt}>{new Date(device.updatedAt).toLocaleString(i18n.resolvedLanguage)}</time></dd>
                </div>
                <div><dt>{t(`${copy}.registrationId`)}</dt><dd><code>{device.id}</code></dd></div>
              </dl>
            </li>
          ))}
        </ul> : <p className="apns-empty">{t(`${copy}.noDevices`)}</p>}
      </div>}
      {status && <div className="apns-result" aria-live="polite">
        <h4>{t(`${copy}.recentResult`)}</h4>
        {last ? <>
          <div className="apns-result-summary">
            <span>{t(`${copy}.${last.test ? 'testResult' : 'taskResult'}`)}</span>
            <time dateTime={last.at}>{new Date(last.at).toLocaleString(i18n.resolvedLanguage)}</time>
            {last.keyId && <code>{last.keyId}</code>}
          </div>
          {last.error ? <pre className="apns-error" role="alert">{last.error}</pre>
            : <p>{t(`${copy}.accepted`)}</p>}
          {last.apnsId && <div className="apns-result-summary">{t(`${copy}.apnsId`)} <code>{last.apnsId}</code></div>}
        </> : <p className="apns-empty">{t(`${copy}.noResult`)}</p>}
      </div>}
      {status?.keys.length ? <a className="apns-apple-link" href="https://developer.apple.com/account/resources/authkeys/list"
        target="_blank" rel="noreferrer">{t(`${copy}.revokeAtApple`)}</a> : null}
      {upload && <FormDialog title={t(`${copy}.upload`)} busy={busy} onClose={closeDialog}
        onSubmit={event => {
          event.preventDefault();
          const { file, metadata } = upload;
          if (file) void run(signal => uploadAPNSKey(metadata, file, signal), next => {
            setStatus(next);
            setUpload(undefined);
          });
        }}
        actions={<>
          <button type="button" className="timer-button" disabled={busy} onClick={closeDialog}>{t('common.cancel')}</button>
          <button type="submit" className="timer-button timer-button-primary" disabled={busy || !upload.file}>
            {t(`${copy}.saveStandby`)}
          </button>
        </>}>
        {visibleError}
        <div className="form-fields apns-upload-fields">
          <label className="apns-file-field">{t(`${copy}.file`)}
            <input className="form-control" type="file" accept=".p8" required disabled={busy}
              onChange={event => selectKeyFile(event.target.files?.[0])} />
          </label>
          <label>{t(`${copy}.teamId`)}
            <input className="form-control" required pattern="[A-Z0-9]{10}" maxLength={10} spellCheck={false}
              disabled={busy} value={upload.metadata.teamId}
              onChange={event => updateMetadata({ teamId: event.target.value.toUpperCase() })} />
          </label>
          <label>{t(`${copy}.keyId`)}
            <input className="form-control" required pattern="[A-Z0-9]{10}" maxLength={10} spellCheck={false}
              disabled={busy} value={upload.metadata.keyId}
              onChange={event => updateMetadata({ keyId: event.target.value.toUpperCase() })} />
          </label>
          <label>{t(`${copy}.bundleId`)}
            <input className="form-control" required spellCheck={false} disabled={busy} value={upload.metadata.bundleId}
              onChange={event => updateMetadata({ bundleId: event.target.value })} />
          </label>
          <label>{t(`${copy}.environment`)}
            <select className="form-control" disabled={busy} value={upload.metadata.environment}
              onChange={event => updateMetadata({ environment: event.target.value === 'production' ? 'production' : 'development' })}>
              <option value="development">{t(`${copy}.development`)}</option>
              <option value="production">{t(`${copy}.production`)}</option>
            </select>
          </label>
        </div>
      </FormDialog>}
      {deletion && <FormDialog title={t(`${copy}.${deletion.external ? 'removeConfiguration' : 'deleteKey'}`)}
        busy={busy} compact onClose={closeDialog}
        onSubmit={event => { event.preventDefault(); changeKey(deletion.keyId, 'delete'); }}
        actions={<>
          <button type="button" className="timer-button" disabled={busy} onClick={closeDialog}>{t('common.cancel')}</button>
          <button type="submit" className="timer-button timer-button-destructive" disabled={busy}>
            {t(`${copy}.${deletion.external ? 'removeConfiguration' : 'deleteKey'}`)}
          </button>
        </>}>
        {visibleError}
        <p className="form-dialog-message">{t(`${copy}.${deletion.external ? 'removeConfirm' : 'deleteConfirm'}`, { keyId: deletion.keyId })}</p>
        {deletion.enabled && <p className="form-dialog-message">{t(`${copy}.deleteActive`)}</p>}
        {!deletion.external && <p className="form-dialog-message">{t(`${copy}.backupReminder`)}</p>}
        <a className="apns-apple-link" href="https://developer.apple.com/account/resources/authkeys/list"
          target="_blank" rel="noreferrer">{t(`${copy}.revokeAtApple`)}</a>
      </FormDialog>}
    </section>
  );
}
