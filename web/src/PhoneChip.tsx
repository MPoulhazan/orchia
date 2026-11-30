import { useEffect, useRef, useState } from 'react';
import { Smartphone } from 'lucide-react';
import { api, type SessionInfo } from './api';

/**
 * Turns Claude Code's Remote Control on or off for one session, so it can be continued from the
 * Claude app. Either way claude relaunches on the same conversation, so it waits until Claude is idle.
 */
export function PhoneChip({ session }: { session: SessionInfo }) {
  const on = session.remoteControl;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const running = session.status === 'running';
  const busy = running && (session.activity === 'working' || session.activity === 'waiting');

  useEffect(() => {
    if (!open) return;
    setError('');
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  async function toggle() {
    setSending(true);
    try {
      await api.setRemoteControl(session.id, !on);
      setOpen(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="model-picker" ref={ref}>
      <button
        className="model-chip phone-chip"
        data-open={open}
        data-on={on}
        title={on ? 'Remote Control on: continue this session from the Claude app' : 'Remote Control off'}
        onClick={() => setOpen(!open)}
      >
        <Smartphone size={13} className="mode-chip-icon" />
        <span>{on ? 'Phone on' : 'Phone'}</span>
      </button>

      {open && (
        <div className="model-popover mode-popover" role="dialog" aria-label="Remote Control">
          <div className="model-group">Remote Control</div>
          <p className="model-note">
            {on
              ? 'This session is open in the Claude app (Code tab) and on claude.ai/code: you can read it, type in it and answer its requests from there. Turning it off ends that link.'
              : 'Opens this session in the Claude app (Code tab) and on claude.ai/code, so you can read it, type in it and answer its requests from your phone. The conversation goes through Anthropic, never through Orchia Cloud. The first time, Claude Code asks in the terminal to enable it.'}
          </p>
          <p className="model-note">
            {busy
              ? 'Claude is busy. You can switch once it is idle.'
              : running
                ? 'Switching relaunches this session and keeps the conversation.'
                : 'Applies the next time this session starts.'}
          </p>
          {on && session.remoteUrl && (
            <p className="model-note">
              <a href={session.remoteUrl} target="_blank" rel="noopener noreferrer">
                Open on claude.ai
              </a>{' '}
              · or find it in the Claude app, Code tab.
            </p>
          )}
          {error && <p className="model-error">{error}</p>}
          <div className="model-actions">
            <button className="btn btn-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" disabled={busy || sending} onClick={toggle}>
              {on ? 'Turn off' : 'Turn on'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
