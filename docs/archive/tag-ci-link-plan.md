# Tag CI link plan

Goal: a failed CI run on a tag links to that tag's row with **View tested change**, as a failed run on the default
branch already links to the push it tested. Fixtures use generic placeholder names only.

Today `projectBranchCi` (`server/activity-highlights.ts`) raises a tag failure with no host
(`fail(entry, undefined, …)`), so the row has no link. A failure with a host gets `ciHost`, which the feed renders as
**View tested change** (`src/ui/feed.ts`). Successful tag builds are unchanged: the feed folds them into the tag row
(`src/ui/linked-tag-builds.ts`).

## Phase 0: owner decisions (before code)

- [x] Link text: reuse **View tested change**, which opens the tag row's detail (with Tag contents)
- [x] Matching rule: the run's `sourceBranch` is `refs/tags/<name>`, its `sourceVersion` equals the tag's commit
      (`peeledObjectId` for an annotated tag, else `newObjectId`), and exactly one highlighted tag row of that repository
      and name matches. A deleted tag, a tag whose commit is unknown, or two matching tag rows give no link.
      Deviation found in real data: pushed annotated tags carry no `peeledObjectId`, so all 5 real failures would get no
      link. The peeled commit now comes from the cached ref when its object equals the pushed tag object, the same rule
      `attachTaggedCommits` uses for folding successful tag builds
- [x] The failure keeps its own red row (no fold), and the tag row itself does not change

## Phase 1: link failed tag runs to their tag row (one PR)

- [x] Test first, seen failing: a failed `individualCI` run on `refs/tags/v1.2.3` at the tag's commit gets `ciHost` = the tag row
- [x] An annotated tag matches on `peeledObjectId`, or on the cached ref's peeled commit for that exact tag object; otherwise no link is made
- [x] No link for: a different commit (tag moved since), a different repository, a deleted tag, two tag rows matching
- [x] The failure stays its own row and keeps its red marker; the tag row gains no CI count and keeps its position and unread state
- [x] Successful tag runs still fold into the tag row as before (existing tests unchanged)
- [x] e2e: the failed tag run row shows **View tested change**, and it opens the tag's detail
- [x] `npm run check:types`, `npm run lint`, `npm test`, `npm run test:ui` pass
- [x] App run on demo or fixture data shows the link; screenshot checked in light and dark
- [x] Local check on a copy of the live database (never committed): count failed tag runs that now get a link, and spot-check that each links to the right tag. Result: 5 of 5 failed tag runs link, all to the tag at the commit they built (0 before the change)

Out of scope: moving the red marker next to the default lane, folding failed tag runs into the tag row, linking
scheduled or manual runs differently, tag rows showing CI counts, any change to successful tag builds.
