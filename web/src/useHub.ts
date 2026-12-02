import { useEffect, useState } from 'react';
import { api, type ConfigNeeded, type PullRequestNeeded, type Project, type RateLimits, type SessionInfo, type SecretExposure, type SecurityNeeded, type Settings, type SignInNeeded, type CloudStatus, type AnswerCounts, type ScheduledItem } from './api';

export interface HubState {
  projects: Project[];
  sessions: SessionInfo[];
  limits: RateLimits | null;
  settings: Settings;
  cloud: CloudStatus;
  answerCounts: AnswerCounts;
  signInNeeded: SignInNeeded[];
  securityNeeded: SecurityNeeded[];
  secretsExposed: SecretExposure[];
  /** Revoked in the last 90 days, for the Security list's history. */
  secretsResolved: SecretExposure[];
  configNeeded: ConfigNeeded[];
  pullRequestsNeeded: PullRequestNeeded[];
  /** Prompts kept for a date, soonest first (server/schedule.ts). */
  scheduled: ScheduledItem[];
}

const NO_SETTINGS: Settings = { model: null, effort: null, permissionMode: null, compactBetweenTasks: true, restartAfterConnectorChange: true, scheduledRun: false, remoteControl: false, remoteNeeds: false, remoteSecurity: false, remoteSessions: false, remoteRunNext: false, remoteStartRuns: false, remoteUsage: false, remoteDietActions: false, remoteTrail: false, remoteStack: false, remoteStackFix: false };

const NO_CLOUD: CloudStatus = { state: 'off', url: '', note: null };

/** Live projects + sessions pushed by the server; reconnects if the server restarts. */
export function useHub() {
  const [state, setState] = useState<HubState | null>(null);
  const [connected, setConnected] = useState(true);

  useEffect(() => {
    let ws: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let closed = false;

    const connect = () => {
      ws = new WebSocket(api.eventsUrl());
      ws.onopen = () => setConnected(true);
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.t === 'state') setState({ projects: msg.projects, sessions: msg.sessions, limits: msg.limits ?? null, settings: msg.settings ?? NO_SETTINGS, cloud: msg.cloud ?? NO_CLOUD, answerCounts: msg.answerCounts ?? { phone: 0, computer: 0 }, signInNeeded: msg.signInNeeded ?? [], securityNeeded: msg.securityNeeded ?? [], secretsExposed: msg.secretsExposed ?? [], secretsResolved: msg.secretsResolved ?? [], configNeeded: msg.configNeeded ?? [], pullRequestsNeeded: msg.pullRequestsNeeded ?? [], scheduled: msg.scheduled ?? [] });
      };
      ws.onclose = () => {
        if (closed) return;
        setConnected(false);
        retry = setTimeout(connect, 1500);
      };
    };
    connect();

    return () => {
      closed = true;
      clearTimeout(retry);
      ws.close();
    };
  }, []);

  return { state, connected };
}
