import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../auth';
import type { TerminalTarget } from '../types/terminal';
import TerminalPanel from './TerminalPanel';

export default function TerminalPage() {
  const principal = useAuthPrincipal();
  const params = new URLSearchParams(window.location.search);
  const jobId = params.get('jobId');
  const workspaceId = params.get('workspaceId');
  const workdir = params.get('workdir') ?? undefined;
  const lang = params.get('lang');
  const language = lang === 'zh' || lang === 'en' ? lang : undefined;
  const fontSize = Number(params.get('fontSize'));
  const { t } = useTranslation(undefined, { lng: language });
  const target: TerminalTarget | undefined = jobId ? { jobId } : workspaceId ? { workspaceId, workdir } : undefined;

  return (
    <main className="terminal-page">
      {principal?.permissions.includes('terminal.open') && target ? (
        <TerminalPanel
          target={target}
          language={language}
          embedded={params.get('embedded') === '1'}
          fontSize={Number.isFinite(fontSize) && fontSize > 0 ? Math.max(8, Math.min(fontSize, 36)) : undefined}
          screenReaderMode={params.get('screenReader') === '1'}
        />
      ) : (
        <p className="terminal-loading" role="alert">
          {t(target ? 'terminal.permissionDenied' : 'terminal.missingTarget')}
        </p>
      )}
    </main>
  );
}
