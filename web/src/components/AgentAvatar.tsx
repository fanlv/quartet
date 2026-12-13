import { useState } from 'react';
import './AgentAvatar.css';

export function AgentAvatar({ name, avatarUrl, color, size = 28 }: {
  name: string;
  avatarUrl?: string;
  color?: string;
  size?: number;
}) {
  const [failedUrl, setFailedUrl] = useState<string>();
  return (
    <span className="agent-avatar" style={{ width: size, height: size, backgroundColor: color }} aria-hidden="true">
      {avatarUrl && avatarUrl !== failedUrl
        ? <img src={avatarUrl} alt="" onError={() => setFailedUrl(avatarUrl)} />
        : [...name.trim()][0]?.toUpperCase() || 'A'}
    </span>
  );
}
