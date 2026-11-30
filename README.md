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

## Quick start

Install **Node.js 26+** and **Git**, then run:

```sh
git clone https://github.com/ddv1982/repo-pulse.git
cd repo-pulse
npm install
npm start
```

Repo Pulse opens in your default browser. If it does not, open the link printed in the terminal. Each start prints a new, single-use sign-in link. Keep the terminal running; press **Ctrl+C** to stop.

**Just exploring?** Run `npm run demo` instead of `npm start`. It uses fictional data stored separately and needs no Azure setup.

## Connect your repositories

1. Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), then sign in with an account that can read your repositories:

   ```sh
   az extension add --name azure-devops
   az login
   ```

2. In Repo Pulse, open **Settings → Check connection**.
3. Open **Repositories → Add repositories** and select your local checkouts. Each needs an Azure DevOps remote (`dev.azure.com` or `*.visualstudio.com`, over HTTPS or SSH). All remote branches are watched.

Run `npm run doctor` if setup fails. **Check for updates** and **Pull** use your normal Git credentials, such as your SSH key.

## What you can do

- **Activity:** Follow branches, pushes, pull requests, and pipeline runs. Search, filter, and save views.
- **Catch up:** Use **Unread only**, mark updates **Seen**, or mark all matching updates seen. **Undo** reverses your last seen change.
- **Git Graph:** Browse a checkout's commit history with linked pull requests and CI results.
- **Repositories:** Add checkouts, sync older activity, check for updates, pull, or switch branches.
- **Settings:** Check Azure access, manage automatic checks, and copy troubleshooting diagnostics.

## Local data and Git actions

Watched repositories, activity, saved filters, and seen state stay on your machine in `.repo-pulse/live.sqlite`. To back up your data, stop Repo Pulse and copy every `live.sqlite*` file. Monitoring runs while the app is running.

Azure activity access is read-only. Confirmed Git actions can fetch, fast-forward, and switch branches; they never create commits, rewrite local history, or discard local work. Removing an old local branch saves a recovery ref first. See [Follow-only](docs/MAINTAINING.md#follow-only) for details.

For more detail, see [coverage and limits](docs/COVERAGE.md), the [roadmap](PLAN.md), or the [maintainer notes](docs/MAINTAINING.md).
