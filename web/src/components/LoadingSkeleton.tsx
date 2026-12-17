import './LoadingSkeleton.css';

export function ChatLoadingSkeleton({ label, className = '' }: { label: string; className?: string }) {
  return (
    <div className={['chat-loading-skeleton', className].filter(Boolean).join(' ')} role="status">
      <div className="chat-loading-rows" aria-hidden="true">
        <div className="chat-loading-bubble"><span /></div>
        <div className="chat-loading-reply">
          <div className="chat-loading-reply-meta"><span /></div>
          <span />
          <span />
        </div>
      </div>
      <span className="chat-loading-label">{label}</span>
    </div>
  );
}

export function ArticleLoadingSkeleton({ label, className = 'article-loading-page', showMetadata = false }: {
  label: string;
  className?: string;
  showMetadata?: boolean;
}) {
  return (
    <div className={className} role="status" aria-label={label}>
      <div className="article-loading-skeleton" aria-hidden="true">
        <div className="article-loading-header">
          <span className="article-loading-title" />
          {showMetadata && <span className="article-loading-meta" />}
        </div>
        {['70%', '54%', '80%'].map(lastLine => (
          <div className="article-loading-paragraph" key={lastLine}>
            <span />
            <span />
            <span style={{ width: lastLine }} />
          </div>
        ))}
      </div>
    </div>
  );
}
