import { useState } from 'react';
import { setAuthPrincipal, useAuthPrincipal } from '../../auth';

async function responseError(response: Response): Promise<string> {
  const raw = await response.text();
  try {
    const body = JSON.parse(raw) as { msg?: string; error?: string };
    return body.msg || body.error || raw;
  } catch {
    return raw;
  }
}

interface AccountSettingsProps {
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
}

export function AccountSettings({ busy, onBusyChange }: AccountSettingsProps) {
  const principal = useAuthPrincipal();
  const [displayName, setDisplayName] = useState(principal?.user.displayName ?? '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, setMessage] = useState('');

  const saveProfile = async () => {
    onBusyChange(true);
    setMessage('');
    try {
      const response = await fetch('/api/v1/auth/me', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const body = await response.json() as { user: NonNullable<typeof principal>['user'] };
      if (principal) setAuthPrincipal({ ...principal, user: body.user });
      setMessage('个人资料已保存。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      onBusyChange(false);
    }
  };

  const changePassword = async () => {
    onBusyChange(true);
    setMessage('');
    try {
      const response = await fetch('/api/v1/auth/password', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      setAuthPrincipal(await response.json());
      setCurrentPassword('');
      setNewPassword('');
      setMessage('密码已修改，其他登录会话已退出。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <div className="account-settings">
      <section className="settings-section">
        <h3 className="settings-section-title">当前账号</h3>
        <p className="settings-section-desc">登录名：{principal?.user.username ?? '—'} · 角色：{principal?.user.roleIds.join(', ') || '—'}</p>
        <div className="settings-form-group">
          <label className="settings-label" htmlFor="account-display-name">显示名称</label>
          <input id="account-display-name" className="settings-input" autoComplete="nickname" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
        </div>
        <button className="settings-btn settings-btn-primary" disabled={busy} onClick={() => void saveProfile()}>保存个人资料</button>
      </section>
      <section className="settings-section">
        <h3 className="settings-section-title">修改密码</h3>
        <div className="form-fields">
          <label>
            当前密码
            <input type="password" autoComplete="current-password" className="settings-input" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
          </label>
          <label>
            新密码
            <input type="password" autoComplete="new-password" className="settings-input" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
          </label>
        </div>
        <div className="settings-btn-group">
          <button className="settings-btn settings-btn-primary" disabled={busy || !currentPassword || !newPassword} onClick={() => void changePassword()}>
            修改密码
          </button>
        </div>
        {message && <pre className="auth-admin-message">{message}</pre>}
      </section>
    </div>
  );
}
