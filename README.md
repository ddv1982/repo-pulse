# Repo Pulse

![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Azure DevOps CLI](https://img.shields.io/badge/Azure%20DevOps-CLI-0078d4?style=flat-square)
![Local storage with SQLite](https://img.shields.io/badge/Storage-local%20SQLite-6860a8?style=flat-square&logo=sqlite&logoColor=white)

A local Azure DevOps activity feed for testers. Watch multiple repositories for branch changes, pushes, pull requests, and pipeline runs in one place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/activity-dark.png">
  <img src="docs/screenshots/activity-light.png" alt="Repo Pulse Activity with day headers, branch lanes, merged pull requests, review votes and CI results.">
</picture>

| Screen       | Light mode                                      | Dark mode                                     |
| ------------ | ----------------------------------------------- | --------------------------------------------- |
| Activity     | [Light](docs/screenshots/activity-light.png) | [Dark](docs/screenshots/activity-dark.png)     |
| PR detail    | [Light](docs/screenshots/pr-detail-light.png) | [Dark](docs/screenshots/pr-detail-dark.png)    |
| Git Graph    | [Light](docs/screenshots/git-graph-light.png) | [Dark](docs/screenshots/git-graph-dark.png)    |
| Repositories | [Light](docs/screenshots/repositories-light.png) | [Dark](docs/screenshots/repositories-dark.png) |
| Settings     | [Light](docs/screenshots/settings-light.png) | [Dark](docs/screenshots/settings-dark.png)    |

## Run locally

Requires **Node.js 26+**, Git, Azure CLI, and the `azure-devops` extension. Repo Pulse uses your existing Azure CLI sign-in. See [Set up the Azure CLI](#set-up-the-azure-cli) if you have not used it before.

```sh
npm ci
npm start
```

`npm start` opens Repo Pulse in your default browser when there is a desktop session. The link it opens, also printed in the terminal, works once and gives the browser this run's access key, which the API requires; every start makes a new one. Set `REPO_PULSE_NO_BROWSER=1` to only print the link. In **Repositories**, choose **Add repositories** and select your local checkouts. Watching a repository includes all its remote branches.

To try it without Azure, run `npm run demo` instead. Demo data is fictional and stored separately.

Repo Pulse has zero runtime npm dependencies and no bundler. Its browser TypeScript is compiled with `tsc` to `dist/` (`npm run build:web`, which runs automatically before `npm start`, `npm run demo`, `npm test`, `npm run test:dom` and `npm run test:ui`; run it yourself before calling `node --test` directly).

## Set up the Azure CLI

1. Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli).
2. Add the Azure DevOps extension: `az extension add --name azure-devops`
3. Sign in with the account that can read your repositories: `az login`
4. Optional: run `npm run doctor` to verify Node.js, Git, Azure CLI, the `azure-devops` extension, and a cached Azure CLI account before starting.

Then start Repo Pulse and use **Settings → Check connection**. Your checkouts need an Azure DevOps remote (`dev.azure.com` over HTTPS or SSH). **Check for updates** and **Pull** use your normal Git credentials, such as your SSH key.

## Use Repo Pulse

- **Activity.** Activity opens with all recorded history. Turn on **Unread only** to catch up. Use the repositories filter in the filter bar to choose which repositories Activity shows; the header refresh checks those repositories from any page. Enter `Ali, Jose` in **Search activity** to match either term, including names such as Alice and José. Use `people:Ali Mor, Jose` to search recorded names with partial words in order. Opening an item never marks it seen. On wider screens, Activity draws a branch tree beside each row's type label: one lane per branch, a solid fork when the commit the branch started at was the tip of, or already on, one other branch, a dotted fork to its pull request target when the origin was not checked, and a curve where a completed pull request merges. A pull request validation run shows the branch of its pull request and joins that branch's lane. The line under a row's title names the repository only when more than one is shown, and the row's branch, with the pull request beside a CI run's branch; a push to several branches names them in its title instead. The next column says what happened (a new branch says where it started), then who did it and when; on wide screens that line sits level with the branch line.
- **Git Graph.** Choose a repository to see the commit history of its linked checkout, including merge parents, local refs and matching Azure PRs and CI runs. Use the checkout bar to check for updates, pull, or switch branches. Choose a branch label with a dotted underline to switch to that watched branch; it asks first and checks the branch the same way as **Switch branch…**. Git Graph never checks out a single commit. Reload graph rereads local refs. Activity also shows updates for commits outside that history.
- **Catch up.** The Activity summary counts every unread update in scope, on every page. Tick **Seen** on a row (tick it again to mark the row unread). **Mark all seen (N)**, or **Mark all matching seen (N)** with filters applied, clears every unread update the page was read with, across all pages; updates recorded after the page loaded stay unread. It asks first when some of those updates are below the rows shown. **Undo** restores the updates changed by your action.
- **Saved filters.** Choose **Save filter…** to save your search, activity type, repository scope, and unread setting. Choosing a saved filter applies it immediately. Edits show **Modified** and stay in your current view until you choose **Update**. Use **More** to save a variation, restore the saved version, or manage the filter.
- **Switch branches.** In **Repositories**, choose **Switch branch…** beside the current branch and pick one of the repository's watched branches. On an Activity detail that names one branch, choose **Switch to …**: a new branch, a push, a build, the source of an active pull request from the same repository, or a completed pull request's target (such as `main`). Repo Pulse verifies the remote and refreshes the local tracking ref before switching. It asks for confirmation if the upstream history was rewritten or the local branch has diverged. Git carries compatible local edits and stops if switching would overwrite them. After an Activity switch, stay on the detail to check for updates or pull the event’s branch. Repositories also offers recovery tools for branches that need attention.
- **Repositories.** See your checked-out branch, sync older activity, or use **Check for updates**. **Pull** asks for confirmation and fast-forwards when Git can preserve your local changes.
- **Sync status.** The header shows whether activity is **Synced**, **Syncing**, **Delayed**, **Paused**, or has a **Problem**, and each enabled repository shows its own sync status in **Repositories**. A disabled repository shows **Disabled** and has no sync status.
- **Settings.** Check Azure DevOps access, manage automatic checks, copy diagnostics from **Troubleshooting**, or **Start from scratch** to delete stored activity and import the last seven days again.

Watches, saved filters, activity, and seen state stay in `.repo-pulse/live.sqlite`. While Repo Pulse runs, SQLite keeps recent writes in `live.sqlite-wal` next to it, so to back up or move your data, stop Repo Pulse first and copy every `live.sqlite*` file. Monitoring runs while the app is open. Azure activity access is read-only. In your checkouts Repo Pulse is follow-only: it moves a checkout only to commits that already exist, upstream or on your own local branch, and it never writes commits, rewrites a local branch's history, or discards local work. Confirmed actions fetch, fast-forward from upstream, and switch to watched branches (an existing local branch keeps its own tip); the one deletion, removing a reviewed old local branch, saves a recovery ref first. It switches only to branches, never to a tag or a single commit. See [Follow-only](docs/MAINTAINING.md#follow-only) for the full rule.

See [coverage and limits](docs/COVERAGE.md), the [roadmap](PLAN.md), and the [maintainer notes](docs/MAINTAINING.md).
