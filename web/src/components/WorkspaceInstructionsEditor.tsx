import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { writeFile } from '../utils/file';
import { PanelDialog } from './PanelDialog';
import './WorkspaceInstructionsEditor.css';

interface WorkspaceInstructionsEditorProps {
  // 工作目录绝对路径，组件内部据此拼接 AI_PROVIDERS 文件路径。
  workdir: string;
  jobId?: string;
  onClose: () => void;
}

// 可编辑的目标文件。AGENTS.md 为全局规则，AGENTS.local.md 为本地覆盖。
type InstructionsFile = 'AGENTS.local.md' | 'AGENTS.md';

const INSTRUCTIONS_FILES: InstructionsFile[] = ['AGENTS.local.md', 'AGENTS.md'];

export function WorkspaceInstructionsEditor({ workdir, jobId, onClose }: WorkspaceInstructionsEditorProps) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<InstructionsFile>('AGENTS.local.md');
  const filePath = `${workdir}/${target}`;
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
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
  // 初始默认 target 探测完成前，load effect 不主动读文件，避免与探测重复请求。
  const pickedDefaultRef = useRef(false);

  const readFile = useCallback(async (path: string): Promise<{ code: number; content?: string }> => {
    const res = await fetch('/api/v1/read-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, job_id: jobId || '' }),
    });
    return res.json();
  }, [jobId]);

  // 打开时探测两个文件，决定默认选中哪个：
  // AGENTS.local.md 有内容就选它（覆盖“都有内容”“只有 local”两种情况），
  // 否则选 AGENTS.md（覆盖“都为空”“只有 md”两种情况）。
  // 探测时已读到选中文件内容，直接填入，避免 load effect 重复请求。
  useEffect(() => {
    let cancelled = false;
    const pick = async () => {
      setLoading(true);
      const read = async (name: InstructionsFile): Promise<string> => {
        try {
          const data = await readFile(`${workdir}/${name}`);
          return data.code === 0 ? (data.content || '') : '';
        } catch {
          return '';
        }
      };
      const [localContent, mdContent] = await Promise.all([
        read('AGENTS.local.md'),
        read('AGENTS.md'),
      ]);
      if (cancelled) return;
      const picked: InstructionsFile = localContent.trim() ? 'AGENTS.local.md' : 'AGENTS.md';
      const next = picked === 'AGENTS.local.md' ? localContent : mdContent;
      contentRef.current = next;
      pickedDefaultRef.current = true;
      setTarget(picked);
      setContent(next);
      setLoading(false);
      setDirty(false);
      setSaveError('');
      setLastSavedAt(null);
    };
    pick();
    return () => { cancelled = true; };
    // 仅在挂载时探测一次；workdir 在编辑器生命周期内不会变化。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // 默认 target 探测会自行填充首次内容，避免与本 effect 重复读取。
    if (!pickedDefaultRef.current) return;
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const data = await readFile(filePath);
        if (!cancelled) {
          const next = data.code === 0 ? (data.content || '') : '';
          contentRef.current = next;
          setContent(next);
        }
      } catch {
        if (!cancelled) {
          contentRef.current = '';
          setContent('');
        }
      }
      if (!cancelled) {
        setLoading(false);
        setDirty(false);
        setSaveError('');
        setLastSavedAt(null);
      }
    };
    load();
    return () => { cancelled = true; };
  }, [filePath, readFile]);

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
    setTarget(next);
  }, [target, dirty, t]);

  const requestClose = () => {
    if (!dirty || window.confirm(t('filePreview.discardChanges'))) onClose();
  };

  return (
    <PanelDialog title={t('chat.headerActions.instructions')} onClose={requestClose}>
      <div className="instructions-editor-header">
        <div className="instructions-editor-target-tabs">
          {INSTRUCTIONS_FILES.map((opt) => (
            <button
              key={opt}
              type="button"
              className={`instructions-editor-target-tab ${target === opt ? 'active' : ''}`}
              aria-pressed={target === opt}
              onClick={() => handleTargetChange(opt)}
              disabled={saving}
            >
              {opt}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="instructions-editor-save-btn"
          onClick={handleSave}
          disabled={saving || !dirty}
        >
          {t(saving ? 'common.saving' : 'common.save')}
        </button>
      </div>
      {loading ? (
        <div className="instructions-editor-loading" role="status">{t('common.loading')}</div>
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
