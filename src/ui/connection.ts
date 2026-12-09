import { dateTime, emptyHtml, html } from './format.ts';
import { setHtml } from './dom.ts';
import type { ConnectionResponse as ConnectionStatus } from '../contract.ts';
import { action } from './actions.ts';

export type ConnectionState = {
  /** Check answers by repository id; a failed request is recorded as an unavailable status. */
  results: Map<string, ConnectionStatus>;
  local: ConnectionStatus | null;
  pending: string | null;
  repoId: string;
};
type ConnectionPage = Pick<import('./refresh.ts').PageState, 'demo' | 'streams'>;

export function connectionResult(connection: ConnectionStatus | undefined, { demo = false, checking = false } = {}) {
  if (demo)
    return html`<p class="help" role="status">Demo mode: Azure CLI is not used, and repositories cannot be added. Start live mode to add your own.</p>`;
  if (!connection) return html`<p class="help" role="status">Detecting your existing Azure CLI configuration…</p>`;
  return html`<div class="connection-summary"><span class="${connection.available ? 'status-good' : 'status-bad'}" role="status">
    ${checking ? 'Checking Azure CLI…' : connection.available ? 'Using existing Azure CLI' : 'Azure CLI needs attention'}</span>
    ${connection.account?.name ? html`<span class="help" title="Azure CLI account context">${connection.account.name}</span>` : emptyHtml}
    <button class="ghost sm" type="button" id="check-picker-connection" ${action('check-connection')} ${checking ? html`aria-disabled="true"` : emptyHtml}>Check again</button></div>
    ${connection.available ? emptyHtml : html`<p class="help">${connection.message}</p>`}`;
}

/**
 * The CLI check under the Repositories picker, rendered again when a check answers. Focus stays on its button.
 */
export function renderConnectionStatus(connection: ConnectionState, demo = false) {
  const status = document.querySelector('#connection-status');
  if (!status) return;
  const focused = status.contains(document.activeElement);
  setHtml(status, connectionResult(connection.local ?? undefined, { demo, checking: connection.pending !== null }));
  if (focused) status.querySelector('button')?.focus({ preventScroll: true });
}

export function connectionStatus(state: ConnectionPage, connection: ConnectionState, repoId: string) {
  const result = connection.results.get(repoId);
  const streams = state.streams.filter(stream => stream.repoId === repoId);
  const lastRead = Math.max(...streams.map(stream => Date.parse(stream.lastSuccess ?? '')).filter(Number.isFinite));
  const access = result?.access;
  if (state.demo) return 'Demo mode';
  if (connection.pending === repoId) return 'Checking…';
  if (connection.local?.available === false) return 'Azure CLI needs attention';
  if (access?.status === 'ok' && Date.parse(access.checkedAt) >= lastRead)
    return `Repository access verified · ${dateTime(access.checkedAt)}`;
  if (access?.status === 'failed' && Date.parse(access.checkedAt) >= lastRead) {
    return access.code === 'FORBIDDEN' ? 'Repository access denied' : 'Repository check failed';
  }
  if (streams.some(stream => stream.error)) return 'Some monitoring reads failed';
  if (Number.isFinite(lastRead)) return `Last monitoring read · ${dateTime(lastRead)}`;
  if (connection.local?.available) return 'CLI installed · access not yet checked';
  return 'Access not yet checked';
}

export function createConnectionController({ request, render }: { request: typeof import('../api.ts').request; render: () => void }) {
  const results: Map<string, ConnectionStatus> = new Map();
  const state: ConnectionState = { results, local: null, pending: null, repoId: '' };
  return {
    state,
    async check(repoId: string = '', { force = false }: { force?: boolean } = {}) {
      if (state.pending !== null || (!force && results.has(repoId))) return;
      state.pending = repoId;
      if (force) render();
      try {
        const result = repoId
          ? await request('GET /api/repos/:id/connection', { params: { id: repoId } })
          : await request('GET /api/connection');
        results.set(repoId, result);
        if (result.signedIn !== undefined || result.version || !result.available || !repoId) state.local = result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const result: ConnectionStatus = { available: false, message };
        if (repoId) result.access = { status: 'failed', checkedAt: new Date().toISOString(), message };
        results.set(repoId, result);
        if (!repoId) state.local = result;
      } finally {
        state.pending = null;
        render();
      }
    },
    select(repoId: string) {
      state.repoId = repoId;
    },
  };
}
