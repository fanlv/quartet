import { useTranslation } from 'react-i18next';
import { formatTokenCount } from '../utils/statsFormat';

function TokenUsageSourceIcon({ estimated }: { estimated: boolean }) {
  return estimated ? (
    <svg className="token-usage-source-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  ) : (
    <svg className="token-usage-source-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 18h11a3.5 3.5 0 0 0 .4-6.98A6 6 0 0 0 6.55 8.8 4.5 4.5 0 0 0 6.5 18Z" />
    </svg>
  );
}

export function TokenUsageBadge({ totalTokens, estimated }: { totalTokens: number; estimated: boolean }) {
  const { t } = useTranslation();
  return (
    <span
      className={`token-usage ${estimated ? 'estimated' : 'reported'}`}
      data-testid="chat-token-usage"
      title={t(estimated ? 'chat.tokenUsageLocalHint' : 'chat.tokenUsageVendorHint')}
      aria-label={t(estimated ? 'chat.tokenUsageLocalLabel' : 'chat.tokenUsageVendorLabel', { count: totalTokens })}
    >
      <TokenUsageSourceIcon key={estimated ? 'estimated' : 'reported'} estimated={estimated} />
      <span>Tokens: {formatTokenCount(totalTokens)}</span>
    </span>
  );
}
