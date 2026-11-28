import type { ITheme } from '@xterm/xterm';
import { CircleDot, CornerDownRight, GitBranch, LayoutGrid, Maximize2, PanelRight, RotateCcw, Square, SquareTerminal, X } from 'lucide-react';
import { api, type Project, type SessionInfo } from './api';
import { TerminalView } from './TerminalView';
import { useState, type HTMLAttributes } from 'react';
import { ConfirmButton } from './ui';
import { Proof, StatusDot, filesChanged, statusLabel, statusOf, timeAgo, waitingText } from './status';
import { ModelPicker } from './ModelPicker';
import { ModeChip } from './ModeChip';
import { PhoneChip } from './PhoneChip';
import { Help } from './HelpCard';
import { HELP } from './help';
import { PermissionButtons, PermissionText } from './Permission';
import { PlanLots, showPlanLots } from './PlanLots';
import { DatedSteps, showDatedSteps } from './Scheduled';
import { QueueBadge, UpNext, showUpNext } from './UpNext';
import { ChangesView, useCopyChanges } from './Changes';
import { ProjectIcon } from './ProjectIcon';

interface Props {
  session: SessionInfo;
  project: Project | null;
  /** The session whose Claude started this one: its label, and how to open it while it is still there. */
  origin?: { label: string; onOpen: (() => void) | null } | null;
  theme: ITheme;
  /** Grid cell: tighter header, smaller font, actions to maximize or leave the grid. */
  compact?: boolean;
  /** Focus view under session tabs: the tab names the session and closes it. */
  tabbed?: boolean;
  active?: boolean;
  focusKey?: number;
  inGrid?: boolean;
  onActivate?: () => void;
  onMaximize?: () => void;
  onToggleGrid?: () => void;
  /** Grid only: the header is the handle that moves the pane, the whole pane is where another one lands. */
  barDrag?: HTMLAttributes<HTMLElement>;
  paneDrop?: HTMLAttributes<HTMLElement>;
  dragState?: 'source' | 'target';
  /** Focus view only: the inspector button. */
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  /** Focus view only: queue GitHub issues, whether Claude works or waits. */
  onPickIssues?: () => void;
}

export function SessionPane(props: Props) {
  const { session, project, theme, compact, tabbed, active, focusKey, inGrid, onActivate, onMaximize, onToggleGrid, barDrag, paneDrop, dragState } = props;
  const exited = session.status === 'exited';
  const paused = session.status === 'suspended';
  // A session in its own copy has a Changes tab next to its terminal (focus view only).
  const [changesFor, setChangesFor] = useState<string | null>(null);
  const showChanges = !compact && !!session.copy && changesFor === session.id;
  const changes = useCopyChanges(session, !compact);

  return (
    <section {...paneDrop} className="pane" data-compact={compact} data-tabbed={tabbed} data-active={active} data-status={statusOf(session)} data-drag={dragState} onFocusCapture={onActivate} onMouseDown={onActivate}>
      <header {...barDrag} className="pane-bar" onDoubleClick={compact ? onMaximize : undefined}>
        {compact && <StatusDot session={session} />}
        {tabbed ? (
          <div className="crumbs">
            {project && <ProjectIcon project={project} size={22} />}
            <span className="crumb-session">{project?.name}</span>
          </div>
        ) : (
          <div className="crumbs">
            {project && <ProjectIcon project={project} size={14} />}
            <span className="crumb-project">{project?.name}</span>
            <span className="crumb-sep">/</span>
            <span className="crumb-session">{session.name}</span>
          </div>
        )}
        {!compact &&
          (session.copy ? (
            <Help className="pane-path-help" discover="ownCopy" entry={{ ...HELP.ownCopy, detail: `${session.copy.branch} · ${session.cwd}` }}>
              <span className="pane-path pane-copy">
                <GitBranch size={13} />
                {session.copy.branch}
              </span>
            </Help>
          ) : (
            <span className="pane-path" title={session.cwd}>
              {session.cwd}
            </span>
          ))}
        {!compact && props.origin && (
          <button
            className="pane-origin"
            disabled={!props.origin.onOpen}
            title={props.origin.onOpen ? `Started by Claude in ${props.origin.label}. Open that session` : `Started by Claude in ${props.origin.label}, which is gone now`}
            onClick={props.origin.onOpen ?? undefined}
          >
            <CornerDownRight size={12} />
            from {props.origin.label}
          </button>
        )}
        {!compact && session.copy && <ViewToggle count={changes.data?.files.length ?? 0} showChanges={showChanges} onChange={(on) => setChangesFor(on ? session.id : null)} />}
        <ModelPicker session={session} />
        {!compact && <ModeChip session={session} />}
        {!compact && <PhoneChip session={session} />}
        <StatusText session={session} compact={compact} />
        {compact && <QueueBadge session={session} />}
        <span className="pane-spacer" />

        {props.onPickIssues && session.status === 'running' && (
          <button className="icon-btn" title="Work on GitHub issues" onClick={props.onPickIssues}>
            <CircleDot size={14} />
          </button>
        )}
        {session.status === 'running' && session.activity === 'working' && (
          <button className="icon-btn pane-stop" title="Stop Claude (Esc)" onClick={() => api.stopSession(session.id).catch(() => {})}>
            <Square size={11} fill="currentColor" />
            {!compact && <span>Stop</span>}
          </button>
        )}
        <button className="icon-btn" title="Restart (keeps the conversation)" onClick={() => api.restartSession(session.id)}>
          <RotateCcw size={14} />
        </button>
        {compact ? (
          <>
            <button className="icon-btn" title="Focus this session" onClick={onMaximize}>
              <Maximize2 size={14} />
            </button>
            <button className="icon-btn" title="Remove from grid" onClick={onToggleGrid}>
              <X size={15} />
            </button>
          </>
        ) : (
          <>
            <button
              className="icon-btn"
              title={inGrid ? 'Remove from grid' : 'Add to grid'}
              data-on={inGrid}
              onClick={onToggleGrid}
            >
              <LayoutGrid size={14} />
            </button>
            {props.onToggleInspector && (
              <button
                className="icon-btn"
                title={props.inspectorOpen ? 'Hide inspector (Alt I)' : 'Show inspector (Alt I)'}
                data-on={props.inspectorOpen}
                onClick={props.onToggleInspector}
              >
                <PanelRight size={14} />
              </button>
            )}
            {tabbed ? null : exited ? (
              <button className="icon-btn" title="Close" onClick={() => api.closeSession(session.id)}>
                <X size={15} />
              </button>
            ) : (
              <ConfirmButton
                className="icon-btn"
                title="End session"
                confirmLabel="End session"
                onConfirm={() => api.closeSession(session.id)}
              >
                <X size={15} />
              </ConfirmButton>
            )}
          </>
        )}
      </header>

      <div className="pane-stage">
        <TerminalView
          sessionId={session.id}
          theme={theme}
          focusKey={focusKey}
          fontSize={compact ? 12 : 13}
          autoFocus={!compact || active}
        />
        {showChanges && <ChangesView session={session} changes={changes} onBack={() => setChangesFor(null)} />}
      </div>

      {compact && statusOf(session) === 'waiting' && (
        <div className="ask-bar">
          <span className="ask-text" title={session.permission ? `${session.permission.verb} ${session.permission.target}` : waitingText(session)}>
            {session.permission ? <PermissionText permission={session.permission} /> : waitingText(session)}
          </span>
          {session.permission ? (
            <PermissionButtons session={session} small />
          ) : (
            <button className="btn btn-secondary" onClick={onMaximize}>
              Answer in the terminal
            </button>
          )}
        </div>
      )}

      {!compact && showPlanLots(session) && <PlanLots session={session} />}
      {!compact && showDatedSteps(session) && <DatedSteps session={session} />}
      {!compact && showUpNext(session) && <UpNext session={session} />}

      {compact && session.summary && ['done', 'idle', 'blocked'].includes(statusOf(session)) && (
        <div className="done-bar" data-status={statusOf(session)} title={session.summary.text}>
          <span className="done-text">
            {session.summary.failed ? <b>Blocked.</b> : <b>Done.</b>} {session.summary.text.replace(/^Stopped: /, '')}
          </span>
          <span className="done-meta">
            <Proof summary={session.summary} />
            {[filesChanged(session.summary.files), timeAgo(session.summary.at)].filter(Boolean).join(' · ')}
          </span>
        </div>
      )}

      {(exited || paused) && (
        <div className="ended-bar" data-compact={compact}>
          <StatusDot session={session} />
          <span className="ended-text">
            <b>
              {paused
                ? 'Paused after Orchia restarted'
                : `Claude exited${session.endedAt ? ` ${timeAgo(session.endedAt)}` : ''}${session.exitCode ? ` (code ${session.exitCode})` : ''}`}
            </b>
            {!compact && <span>The conversation is saved. Restart picks it up where it stopped.</span>}
          </span>
          <span className="pane-spacer" />
          <button className="btn btn-primary" onClick={() => api.resumeSession(session.id)}>
            <RotateCcw size={compact ? 12 : 14} />
            {compact ? 'Restart' : 'Restart, keep the conversation'}
          </button>
          <button className="btn btn-secondary" onClick={() => api.restartSession(session.id, true)}>
            New conversation
          </button>
          {!compact && (
            <button className="btn btn-ghost" onClick={() => api.closeSession(session.id)}>
              Close
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function StatusText({ session, compact }: { session: SessionInfo; compact?: boolean }) {
  const status = statusOf(session);
  if ((status === 'idle' || status === 'done') && session.stoppedByUser) {
    return (
      <span className="pane-status" data-status="stopped" title="You stopped the last turn before it finished.">
        Stopped by you
      </span>
    );
  }
  if (status === 'idle' || status === 'starting') return null;
  const why = status === 'waiting' ? waitingText(session) : status === 'stuck' ? session.stuck : status === 'blocked' ? session.detail : null;
  const text = !compact && why ? `${statusLabel[status]} · ${why.replace(/^Stopped: /, '')}` : statusLabel[status];
  return (
    <span className="pane-status" data-status={status} title={why ?? session.detail ?? undefined}>
      {text}
    </span>
  );
}

/** Terminal | Changes, for a session in its own copy. The count comes from the copy's diff. */
function ViewToggle({ count, showChanges, onChange }: { count: number; showChanges: boolean; onChange: (changes: boolean) => void }) {
  return (
    <div className="view-toggle" role="tablist" aria-label="Terminal or changes">
      <button role="tab" aria-selected={!showChanges} onClick={() => onChange(false)}>
        <SquareTerminal size={13} />
        Terminal
      </button>
      <Help entry={HELP.changes} discover="changes">
        <button role="tab" aria-selected={showChanges} onClick={() => onChange(true)}>
          Changes
          {count > 0 && <span className="view-count">{count}</span>}
        </button>
      </Help>
    </div>
  );
}
