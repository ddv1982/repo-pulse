# Azure account switch plan

Goal: after `az login` (or `az account set`) switches the Azure CLI to another account, sync stops using the previous
account's access token on its next request, instead of up to about an hour later. Fixtures use generic placeholder
names only.

## Problem

`createRestReader` (`server/azure-rest.ts`) gets a token from `az account get-access-token` and keeps it until shortly
before it expires. It drops the token early only when Azure answers 401. After an account switch the old token is still
valid, so nothing fails: REST reads (pushes, PRs, builds) keep running as the previous account until the token expires.
Meanwhile the connection screen calls `az account show`, which reads local metadata and already names the new account.
Calls that go through the CLI itself (`cli.run`, for example the repository check) already follow the current account.

Not yet seen live: the behaviour follows from the code; Phase 3 confirms it on a real machine.

## Phase 0: owner decision (before code)

How the reader notices a switch. Each option drops the cached token, so the next request fetches one for the current
account.

- **A. Watch the CLI profile file (recommended).** `az login` and `az account set` rewrite `azureProfile.json` in the
  CLI config folder (`AZURE_CONFIG_DIR`, else `~/.azure`). Before using a cached token the reader compares the file's
  modification time and size with those recorded when the token was fetched; a difference drops the token. Cost: one
  `stat` per request, no extra process. Catches the switch on the next request. Relies on a CLI file that has been
  stable for years; if it cannot be read, the reader keeps today's behaviour.
- **B. Ask the CLI who is signed in.** Run `az account show` at most once a minute while syncing and drop the token when
  the account changes. No reliance on CLI files, but an extra CLI process every minute during sync, and up to a minute
  of delay.
- **C. Only when the connection screen checks.** `checkConnection` drops the token when it sees a different account
  than last time. Cheapest, but a switch made in a terminal is only noticed when someone opens the connection screen or
  presses Check again; otherwise the hour remains.

- [x] Choose A, B or C: the owner chose A on 2026-12-09

## Phase 1: reproduce (test first)

- [x] Unit test in `test/azure-rest.test.ts`, seen failing: a fake CLI returns token A, then the account switches and
      the fake returns token B; the next read sends token B. Today it sends A
- [x] Guard test: with no switch, consecutive reads reuse the cached token and call the CLI once
- [x] Guard test: a switch while a token is being fetched renews it on the following read (the token is stamped with
      the profile its fetch began under). Reads sharing one renewal are already covered by the existing concurrent-401
      test

## Phase 2: implement (for option A; adjust if Phase 0 picks B or C)

- [x] `createRestReader` takes a `profileStamp: () => string | undefined` dependency, records the stamp with each token,
      and drops a cached token whose stamp no longer matches; `undefined` (unreadable) never drops it
- [x] `server/runtime.ts` passes a stamp read from `azureProfile.json` in `AZURE_CONFIG_DIR` or the home `.azure`
      folder, on Windows too (`%USERPROFILE%\.azure`)
- [x] Guard test: an unreadable or missing profile file keeps today's behaviour
- [x] From review: a relative `AZURE_CONFIG_DIR` resolves against where the app started, both for the watcher and for
      the Windows pip launcher (which runs `az` from its `Scripts` folder), so both read the same profile
- [x] Demo mode and the test fixtures are unaffected (demo mode builds no REST reader; tests pass no stamp)

## Phase 3: live check

- [x] On this machine, with logging of token fetches (not of tokens): change the CLI profile (`az account set` to the
      current subscription, or a second account if one is available) while the app runs; the next sync request fetches
      a new token, and requests without a change fetch none. Token values are never printed or committed. Result
      (2026-12-09): `az account set` to the current subscription changed the stamp; two reads before it fetched one
      token, and two reads after it fetched exactly one more

## Finish

- [x] `npm run check:types`, `npm run lint`, `npm test`, `npm run test:ui` pass
- [ ] Review, PR, merge

Out of scope: showing in the UI which account sync is using, the CLI's own token cache, and accounts used by the Azure
DevOps extension's stored PAT (`az devops login`).
