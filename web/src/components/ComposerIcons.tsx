interface IconProps {
  className?: string;
}

export function ConfigurationIcon({
  kind,
  className = 'model-tag-leading-icon',
}: IconProps & { kind: 'model' | 'thought' }) {
  if (kind === 'model') {
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <rect x="9" y="9" width="6" height="6" rx="1" />
        <path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2" />
      </svg>
    );
  }
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 4A2.5 2.5 0 0 0 7 6.5v.3A3 3 0 0 0 5 12a3 3 0 0 0 2 5.2v.3A2.5 2.5 0 0 0 9.5 20M14.5 4A2.5 2.5 0 0 1 17 6.5v.3a3 3 0 0 1 2 5.2 3 3 0 0 1-2 5.2v.3a2.5 2.5 0 0 1-2.5 2.5M9.5 4v16M14.5 4v16M7 9h2.5M14.5 9H17M7 15h2.5M14.5 15H17" />
    </svg>
  );
}

export function ClockIcon({ className = 'duration-badge-icon' }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

export function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
      <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
    </svg>
  );
}

const activityPaths = {
  read: 'M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  edit: 'M4 16.5 15.6 4.9a2.5 2.5 0 0 1 3.5 3.5L7.5 20H4v-3.5ZM13.5 7l3.5 3.5',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0ZM14.5 14.5 20 20',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3a13 13 0 0 0 0 18 13 13 0 0 0 0-18Z',
  command: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  tool: 'M20.5 8a5 5 0 0 1-6.7 4.7l-6.7 6.7a2 2 0 0 1-2.8-2.8l6.7-6.7A5 5 0 0 1 17 3.7l-2.7 2.7 3.3 3.3 2.9-2.9V8Z',
  chevron: 'm9 6 6 6-6 6',
  success: 'm5 12 4 4L19 6',
  error: 'M7 7l10 10M17 7 7 17',
  incomplete: 'M6 12h12',
  running: 'M12 3a9 9 0 1 1-9 9',
};

export function ChatActivityIcon({ kind, className }: IconProps & { kind: keyof typeof activityPaths }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={activityPaths[kind]} />
    </svg>
  );
}
