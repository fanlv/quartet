import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { readFile, writeFile } from '../utils/file';
import { PanelDialog } from './PanelDialog';
import './AgentInstructionsEditor.css';

interface AgentInstructionsEditorProps {
  workdir: string;
  jobId?: string;
  file?: InstructionsFile;
  onClose: () => void;
}

type InstructionsFile = 'AGENTS.local.md' | 'AGENTS.md';

const INSTRUCTIONS_FILES: InstructionsFile[] = ['AGENTS.local.md', 'AGENTS.md'];

export function AgentInstructionsEditor({ workdir, jobId, file, onClose }: AgentInstructionsEditorProps) {
  const { t } = useTranslation();
  const [selectedFile, setSelectedFile] = useState<InstructionsFile>();
  const [defaultFile, setDefaultFile] = useState<InstructionsFile>('AGENTS.md');
  const requestedFile = file ?? selectedFile;
  const target = requestedFile ?? defaultFile;
  const directory = workdir.replace(/\/$/, '');
  const filePath = `${directory}/${target}`;
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [dirty, setDirty] = useState(false);
  // lastSavedAt records the wall-clock time of the most recent successful
  // write. It persists across typing so that a user who keeps editing after
  // a Save still sees confirmation that their earlier click went through —
  // otherwise a slow network + a single keystroke would silently swallow
  // the "Saved" state and leave them unsure whether to click Save again.
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const contentRef = useRef('');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = (name: InstructionsFile) => readFile(`${directory}/${name}`, jobId, { missingAsEmpty: true, signal });
    const load = async () => {
      let name = requestedFile ?? 'AGENTS.local.md';
      setLoading(true);
      setLoadError('');
      setDirty(false);
      setSaveError('');
      setLastSavedAt(null);
      try {
        let data = await read(name);
        if (signal.aborted) return;
        if (!requestedFile && !data.content.trim()) {
          name = 'AGENTS.md';
          data = await read(name);
        }
        if (signal.aborted) return;
        if (data.binary || data.truncated) throw new Error(data.content);
        contentRef.current = data.content;
        setContent(data.content);
      } catch (reason) {
        if (!signal.aborted) {
          setLoadError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        if (!signal.aborted) {
          setDefaultFile(name);
          setLoading(false);
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [directory, jobId, requestedFile]);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value;
    contentRef.current = next;
    setContent(next);
    setDirty(true);
    // Clear a prior error so the user can retry, but DON'T touch
    // lastSavedAt — keeping it lets the status line keep showing
    // "Saved at HH:MM:SS · unsaved changes" instead of going blank.
    setSaveError('');
  }, []);

  const handleSave = useCallback(async () => {
    // Snapshot the content we're about to persist. If the user types during
    // the async write, `content` state will diverge from `saved` and we must
    // NOT clear the dirty flag — otherwise the "Save" button disables and
    // the latest keystrokes look persisted when they aren't.
    const saved = content;
    setSaving(true);
    setSaveError('');
    try {
      await writeFile(filePath, saved, jobId);
      // Record the successful save independently of the post-save draft
      // state. If the user typed during the await, the status line still
      // shows "Saved at HH:MM:SS · unsaved changes" so they can tell the
      // earlier click went through and know they have new edits to save.
      setLastSavedAt(Date.now());
      if (contentRef.current === saved) {
        setDirty(false);
      }
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }, [filePath, content, jobId]);

  const handleTargetChange = useCallback((next: InstructionsFile) => {
    if (next === target) return;
    // 切换文件前若有未保存改动，先确认，避免静默丢失正在编辑的内容。
    if (dirty && !window.confirm(t('filePreview.discardChanges'))) {
      return;
    }
    setLoading(true);
    setSelectedFile(next);
  }, [target, dirty, t]);

  const requestClose = () => {
    if (!dirty || window.confirm(t('filePreview.discardChanges'))) onClose();
  };

  return (
    <PanelDialog title={t('chat.headerActions.instructions')} onClose={requestClose}>
      <div className="instructions-editor-header">
        {file ? (
          <span className="instructions-editor-file">{filePath}</span>
        ) : (
          <div className="instructions-editor-target-tabs">
            {INSTRUCTIONS_FILES.map((opt) => (
              <button
                key={opt}
                type="button"
                className={`instructions-editor-target-tab ${target === opt ? 'active' : ''}`}
                aria-pressed={target === opt}
                onClick={() => handleTargetChange(opt)}
                disabled={saving || loading}
              >
                {opt}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="instructions-editor-save-btn"
          onClick={handleSave}
          disabled={loading || !!loadError || saving || !dirty}
        >
          {t(saving ? 'common.saving' : 'common.save')}
        </button>
      </div>
      {loading ? (
        <div className="instructions-editor-loading" role="status">{t('common.loading')}</div>
      ) : loadError ? (
        <div className="instructions-editor-load-error" role="alert">
          {t('common.loadFailed')}{'\n'}{loadError}
        </div>
      ) : (
        <textarea
          className="instructions-editor-textarea"
          aria-label={target}
          value={content}
          onChange={handleChange}
          spellCheck={false}
        />
      )}
      {saveError ? (
        <div className="instructions-editor-status instructions-editor-error" role="alert">
          {t('common.saveFailed')}
          {'\n'}{saveError}
        </div>
      ) : (
        <div className="instructions-editor-status" role="status">
          {saving && t('common.saving')}
          {!saving && lastSavedAt !== null && (
            <>
              {t('filePreview.saved')} {new Date(lastSavedAt).toLocaleTimeString()}
              {dirty && ` · ${t('filePreview.unsaved')}`}
            </>
          )}
        </div>
      )}
    </PanelDialog>
  );
}
