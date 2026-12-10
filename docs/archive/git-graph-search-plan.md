# Git Graph search: findings and phased plan

Investigated 2026-11-30 at `d4c7b2d`; the first implementation shipped in PR #161.

## Update: Activity search parity (replaces earlier decisions)

Git Graph search now works like the Activity feed, which is the reference:

- **Same search language.** Commas separate terms, and any term may match. A term matches as typed, including its spaces, ignoring case and Latin accents. A term of two or more words also matches the author's name by word starts, as People does, so plain `Jo Dij` finds **José van Dijk** on both pages. `| people:Jo Dij` filters by author name with Activity's word-prefix matching. Quoting the whole search keeps a literal `people:` searchable. Terms match the SHA, subject, message body, author, author email and ref labels.
- **Only matching commits are shown.** Each match connects to its nearest matching ancestors. A line that passes hidden commits is dashed, and the status says so. Clearing the search restores the full graph.
- **The server searches local history automatically.** Search starts 250 ms after typing stops, as in Activity. The server keeps an index of the checkout's history per scope and snapshot and reads more history only as a search needs it, up to 100,000 commits and about one second per request. The browser asks again until it has 50 matches or has searched everything. **Stop search**, **Continue search** and **Load more matches** replace **Search older history**. A changed checkout is reported instead of mixing results from two snapshots.
- On a generated 20,000-commit history, a search with no match took about 0.6 s the first time and about 15 ms once indexed.

The rules below that keep every row visible, require Enter to move between matches, or load older history only on request are replaced by this section. The investigation that follows describes the state before PR #161.

## What we found before the change

The displayed commit subject **is already searchable**. The problem is a combination of limited history, strict phrase matching, inconsistent author matching, and weak feedback. The investigation establishes these failure modes; it cannot identify which query caused the original report without that query and checkout.

| Finding | Evidence and consequence |
| --- | --- |
| Only loaded commits are searched | History loads 50 commits at a time. A matching older commit returns no result until the reader clicks **Load more commits**. The status mentions this, but search cannot retrieve it. |
| Spaces mean an exact substring | `fix timeout` misses **Fix login timeout**. Words cannot match across the subject and author: `login José` also misses. Commas mean alternatives, rather than requiring both terms. |
| Author matching depends on syntax | For **José van Dijk**, `Jose van Dijk` works with accent folding, but `Jo Dij` fails. `people:Jo Dij` succeeds because it uses a different matcher that accepts ordered name prefixes. |
| Combining text and people is fragile | `login | people:José` works. `login people:José` and `login  |  people:José` fail. The help gives a standalone people example without explaining the combined syntax. |
| Data is narrower than “commit message” or “people” suggests | Git supplies the subject and author display name (`%s`, `%aN`). Message bodies, author email, and committer identity are absent. There is no Azure identity lookup. |
| History has a branch scope | Traversal starts from HEAD, its upstream and the selected base. It does not search every local branch. Shallow checkouts have additional missing history. |
| Results are easy to overlook | Search highlights rows without filtering or jumping to the first match. The reader must click **Next match** to scroll. There is no Enter/Shift+Enter match navigation. A match makes the subject bold even when only the author or ref matched; matched text is not marked. |

Relevant code: [matching and controller](../../src/ui/git-graph.ts), [name matching and term parsing](../../src/search-terms.ts), [shared search syntax](../../src/ui/activity-search.ts), [search help](../../src/ui/search-field.ts), [Git traversal and paging](../../server/git-history.ts), [API data](../../src/contract.ts).

## Search behavior

Use one representative row to define acceptance before changing matching:

> **Fix login timeout** · **José van Dijk** · ref **feature/auth** · commit **abcdef123…**

- Plain words must all match somewhere in the subject, author or ref: `fix timeout` and `login José` find this row. Different words may match different fields.
- Quoted phrases require a consecutive phrase: `"login timeout"` matches; `"fix timeout"` does not. Commas outside quotes preserve the existing “any alternative” behavior. A comma inside quotes stays literal.
- Case and Latin accents do not affect matching. Both plain queries and `people:` accept `Jo Dij`.
- Use one search box, as in Activity. `people:Jo Dij, Ali` accepts either author. `login | people:Jo Dij` requires both the text and the author. The separator accepts flexible whitespace, and quoting keeps a literal `people:` phrase searchable.
- SHA matching stays prefix-based. `people:` searches Git author display names and emails.
- Keep every graph row and its lanes visible. Searching finds and navigates matches without removing ancestry context.

These are deliberate changes to matching semantics. Check examples for short names, punctuation, quoted commas and mixed subject/author queries before implementation. Keep graph-specific parsing separate from Activity behavior; the current shared helpers also support Activity and saved filters.

## Phase 1 — Make loaded-history matching reliable

Implement the behavior above in a small graph-search module that returns matching commit IDs and the fields that matched. Add concise examples in the search help. Preserve existing comma alternatives, `people:` queries, clear behavior and name limits. Show useful feedback for unfinished or invalid input.

**Done when:** the representative examples pass; full displayed subjects can be found; author prefix matching agrees in both entry paths; whitespace no longer breaks combined queries; literal reserved syntax remains searchable; Activity and saved-filter behavior is unchanged. Add focused matcher tests and rendered-control checks.

## Phase 2 — Make matches easy to find and understand

Show a compact **1 of N matches · 50 commits searched** status. Enter/Shift+Enter navigate forward/backward with wrapping; retain visible buttons. Keep typing focused in the input without scrolling on each keystroke. Mark the actual matching text in subject, author or ref, with escaped rendering and accessible active-result feedback. Do not bold the subject for an author-only match.

Always state the searched scope. Use **No matches in 50 loaded commits. Older history has not been searched** when more pages exist. Show shallow-history and stale-checkout limitations. Preserve position when following a PR/CI link and returning.

**Done when:** keyboard and pointer navigation agree; clear, repository changes and reload reset the active match predictably; focus and graph lanes survive updates; phone layouts and both themes remain readable. Extend the existing Git Graph browser test for these workflows.

## Phase 3 — Find matches beyond the first page

Add an explicit **Search older history** action for the current graph scope. First measure sequential paging on representative small and large checkouts. Implement cancellable, bounded batches with progress, an explicit continuation, and distinct complete/partial/error states. Discard responses when the query, repository or snapshot changes. Do not automatically load unlimited history on each keystroke.

Start with existing snapshot-bound pages so search and graph have the same ordering and matching rules. Measure DOM/render cost as history grows. If paging cannot meet the agreed responsiveness target, design a dedicated bounded server search with a way to open a result in its graph context before shipping this phase. Avoid a filtered commit list connected by invented graph edges.

**Done when:** a match after commit 50 is discoverable through search; cancellation and stale responses are safe; a partial scan never says there are no matches in all history; shallow and changed-history states stay explicit; interaction remains responsive at the measured limits. Preserve local, read-only Git behavior and make no Azure calls.

## Phase 4 — Extend coverage only where needed

Evaluate full message bodies, author email and an **all local branches** scope after the earlier phases. Each requires an explicit data/scope decision and a visible explanation of why a row matched. Body matches need a message excerpt or detail; searching invisible text without explanation would repeat the current feedback problem. Never imply that local history includes commits absent from the checkout.

## Validation completed

- Ran the production renderer against a controlled row to reproduce the query differences above, including accent folding, author prefixes and whitespace sensitivity.
- Created and removed a temporary Git repository with 51 commits on main and an unrelated branch. Verified the older match appears only on page two, bodies/emails are absent, and the unrelated branch is excluded.
- All eight existing Git Graph unit tests and the main Git Graph browser workflow passed. That workflow checks exact subject matching, `people:` prefixes, match navigation and manual loading of an older author match; these passing expectations explain why the UX gaps were not caught.

Recommended order: phases 1 and 2 together establish trustworthy everyday search; phase 3 removes the paging obstacle. Phase 4 is a separate scope expansion.
