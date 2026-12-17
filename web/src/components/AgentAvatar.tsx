import { useState } from 'react';
import './AgentAvatar.css';

export function AgentAvatar({ name, avatarUrl, color, size = 28 }: {
  name: string;
  avatarUrl?: string;
  color?: string;
  size?: number;
}) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const src = avatarUrl !== failedUrl ? avatarUrl : undefined;
  return (
    <span className="agent-avatar" style={{ width: size, height: size, backgroundColor: src ? 'transparent' : color }} aria-hidden="true">
      {src
        ? <img key={src} src={src} alt="" onError={() => setFailedUrl(src)} />
        : [...name.trim()][0]?.toUpperCase() || 'A'}
    </span>
  );
}
