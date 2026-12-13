import { useTranslation } from 'react-i18next';

export function TimelineBackToBottom({ hasPending, onClick }: { hasPending: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  const label = t(hasPending ? 'chat.timeline.newMessages' : 'chat.timeline.backToBottom');
  return (
    <div className="timeline-back-to-bottom-layer">
      <button type="button" className="timeline-back-to-bottom" data-testid="timeline-back-to-bottom"
        aria-label={label} onClick={onClick}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 5v14M5 12l7 7 7-7" />
        </svg>
        <span>{label}</span>
      </button>
    </div>
  );
}
