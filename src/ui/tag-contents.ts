import { branchName, safeAzureUrl } from '../events.ts';
import type { TagFile } from '../contract.ts';
import { action } from './actions.ts';
import { azureLink, emptyHtml, html, type SafeHtml } from './format.ts';
import type { TagContentsView, TagList } from './tag-contents-controller.ts';

const tagName = (ref: string) => ref.replace(/^refs\/tags\//, '');

function snapshotUrl(webUrl: string, commit: string, path = '/') {
  const safe = safeAzureUrl(webUrl);
  if (!safe) return '';
  const url = new URL(safe);
  url.search = new URLSearchParams({ version: `GC${commit}`, path }).toString();
  url.hash = '';
  return url.href;
}

function fileRow(webUrl: string, base: string, target: string, file: TagFile) {
  const deleted = file.change.split(',').some(change => change.trim().toLowerCase() === 'delete');
  const link = azureLink(snapshotUrl(webUrl, deleted ? base : target, file.path), file.path, 'tag-file-link');
  return html`<li><span class="chip">${file.change}</span> <code>${file.previousPath ? html`${file.previousPath} → ` : emptyHtml}${link === emptyHtml ? file.path : link}</code></li>`;
}

function list<T>(heading: string, data: TagList<T>, button: 'more-tag-commits' | 'more-tag-files', row: (item: T) => SafeHtml) {
  return html`<div class="tag-list">
    <h3>${heading}</h3>
    ${data.items.length ? html`<ul class="detail-list">${data.items.map(row)}</ul>` : emptyHtml}
    ${data.nextSkip === null && !data.items.length ? html`<p class="help">No ${heading.toLowerCase()}.</p>` : emptyHtml}
    ${data.error ? html`<p class="status-bad" role="status">${data.error}</p>` : emptyHtml}
    ${data.nextSkip !== null ? html`<button id="${button}" class="ghost sm" ${action(button)} ${data.busy ? html`disabled` : emptyHtml}>${data.busy ? 'Loading…' : data.error ? 'Retry' : 'Load more'} ${heading.toLowerCase()}</button>` : emptyHtml}
  </div>`;
}

function branchContent(branch: TagContentsView['branch']) {
  if (!branch || 'busy' in branch) return html`<p class="help" role="status">Checking the default branch…</p>`;
  const reload = html`<button id="load-tag-branch" class="ghost sm" ${action('load-tag-branch')}>${'error' in branch ? 'Retry' : 'Refresh'} branch comparison</button>`;
  if ('error' in branch) return html`<p class="status-bad" role="status">${branch.error}</p>${reload}`;
  if ('unavailable' in branch.value) return html`<p class="help">${branch.value.unavailable}</p>${reload}`;
  const { name, comparison } = branch.value;
  const label = branchName(name);
  return html`<p>${comparison.common === comparison.target ? html`<strong>${label}</strong> contains this tag’s commit.` : html`This tag has commits outside <strong>${label}</strong>.`}
    ${comparison.ahead} ahead · ${comparison.behind} behind · <code title="${comparison.base}">${comparison.base.slice(0, 8)}</code></p>${reload}`;
}

export function renderTagContents(webUrl: string, view: TagContentsView | undefined) {
  const read = view?.snapshot;
  const busy = read && 'busy' in read;
  const button = html`<button id="load-tag-contents" class="btn sm" ${action('load-tag-contents')} ${busy ? html`disabled` : emptyHtml}>${busy ? 'Loading…' : read ? 'Reload tag contents' : 'Load tag contents'}</button>`;
  return html`<section class="detail-section tag-contents">
    <div class="detail-section-head"><h2>Tag contents</h2>${button}</div>
    ${view ? contents(webUrl, view) : emptyHtml}
  </section>`;
}

function contents(webUrl: string, view: TagContentsView) {
  const { snapshot, comparison, selected } = view;
  if ('busy' in snapshot) return html`<p class="help" role="status">Resolving the recorded tag revision…</p>`;
  if ('error' in snapshot) return html`<p class="status-bad" role="status">${snapshot.error}</p>`;
  if ('unavailable' in snapshot.value) return html`<p class="help">${snapshot.value.unavailable}</p>`;
  const { target, bases, suggested } = snapshot.value;
  return html`<div class="tag-snapshot">
      <p>Tagged commit <code>${target.commit}</code> ${azureLink(snapshotUrl(webUrl, target.commit), 'Open snapshot in Azure DevOps')}</p>
      ${branchContent(view.branch)}
    </div>
    ${
      bases.length
        ? html`<div class="tag-base">
      <label for="tag-base">Compare with</label>
      <select id="tag-base" class="control" ${action('choose-tag-base')}>
        <option value="" ${selected ? emptyHtml : html`selected`}>Choose a base tag</option>
        ${bases.map(name => html`<option value="${name}" ${name === selected ? html`selected` : emptyHtml}>${tagName(name)}${name === suggested?.name ? ' (suggested)' : ''}</option>`)}
      </select>
      ${view.baseError ? html`<p class="status-bad" role="status">${view.baseError}</p><button id="retry-tag-base" class="ghost sm" ${action('retry-tag-base')}>Retry comparison</button>` : emptyHtml}
      ${selected && !comparison && !view.baseError ? html`<p class="help" role="status">Resolving comparison tag…</p>` : emptyHtml}
    </div>`
        : html`<p class="help">No other tags are available from the latest activity sync.</p>`
    }
    ${comparison ? renderComparison(webUrl, target.commit, comparison) : emptyHtml}`;
}

function renderComparison(webUrl: string, target: string, comparison: NonNullable<TagContentsView['comparison']>) {
  const { base, relation, commits, files } = comparison;
  return html`<p class="help">Base commit <code title="${base.commit}">${base.commit.slice(0, 8)}</code></p>
    ${relation && relation.common !== base.commit ? html`<p class="help">The base tag is outside this tag’s history. Changed files compare the two snapshots directly.</p>` : emptyHtml}
    ${list(
      'Commits',
      commits,
      'more-tag-commits',
      item => html`<li><code title="${item.commitId}">${item.commitId.slice(0, 8)}</code><span>${item.comment}</span></li>`,
    )}
    ${list('Changed files', files, 'more-tag-files', item => fileRow(webUrl, base.commit, target, item))}`;
}
