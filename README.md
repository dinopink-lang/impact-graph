# Impact Graph for Jira

Forge app (Codegeist 2026) that shows the live dependency map of a
Jira issue: its **Blast Radius** (which issues are affected if this
one changes) and its **Stale Links** (done issues that Confluence
pages still link to). Custom UI issue panel + dashboard gadget +
Rovo agent "Work Context Guide". No licence, no Marketplace listing —
distribution is via installation link (see GOAL.md, gap #6).

## Modules

- `jira:issuePanel` — "Impact Graph": SVG graph (vertical layout,
  one row per hop) + "Linked issues" details table (issue keys link
  to `/browse/<key>`) + "Stale Links" tab. Keyboard accessible
  (nodes are focusable, Enter/Space re-centres).
- `jira:dashboardGadget` — "Stale links in this project": done
  issues in one project that Confluence pages still link to, with a
  Refresh button.
- `rovo:agent` — "Work Context Guide", actions `whos-working-on`
  (Teamwork Graph: items assigned to a person, paginated to 100)
  and `blast-radius` (same traversal as the panel).

## How the graph is built (honest)

- Traversal is Jira REST `issuelinks` + BFS (`src/graph-data.js`),
  up to 3 hops, max 50 nodes. There is no curated Teamwork Graph
  query for issue↔issue links, and persisted-Cypher registration
  failed on three routes — so the traversal is NOT "powered by
  Teamwork Graph". TWG *is* used for user/team data
  (`atlassianUserAssignedJiraWorkItems`,
  `atlassianUserInTeams`) and the Rovo whos-working-on action.
- Stale detection is Jira REST `remotelink` per issue; "done" means
  the Jira `statusCategory` is `done`, not a status name.
- All data access is `asUser()`. No storage, no external egress, no
  CDN, no analytics. Scopes: 6 (`read:graph:user:atlassian`,
  `read:graph:issue:jira`, `read:graph:issue-status:jira`,
  `read:graph:team:atlassian`, `read:jira-user`, `read:jira-work`).

## Dashboard gadget setup (1× Save required — platform behaviour)

A gadget that declares an `edit` view is treated by Jira as
"not configured" until its configuration is saved **once** — Jira
shows its own *"This gadget hasn't been configured yet"* placeholder
instead of the gadget view on first load, so no in-view default can
run before that first save. There is no manifest field for a default
configuration. After the first save the gadget works normally and
the configuration persists.

1. Add the "Stale links in this project" gadget to a dashboard.
2. Click **Edit** on the dashboard, open the gadget's configuration
   (the form is pre-filled with `CLSD`, the demo project).
3. Click **Save** (the edit view closes itself). The gadget now
   shows the stale links for that project. To check a different
   project, edit the gadget and save another project key.

## Develop

```bash
npm run build   # esbuild: panel + gadget + gadget-config bundles
forge lint      # must be clean before deploying
forge deploy --non-interactive -e development
forge install --non-interactive --upgrade --confirm-scopes \
  --site https://one-atlas-vfne.atlassian.net --product jira \
  --environment development   # only when the manifest changed
```

Tests (harness, no Forge runtime needed — see
`~/workspace/goals/codegeist-2026-hackathon/hidden_files/forge-test/`):

```bash
cp -r ~/workspace/goals/codegeist-2026-hackathon/hidden_files/forge-test /tmp/forge-test
cd /tmp/forge-test && node test.mjs && node test-frontend.mjs \
  && node test-weburl-fallback.mjs && node repro-round3.mjs \
  && FAIL_ISSUE_READ=CLSD-9 node repro-round3-fail.mjs \
  && FAIL_ISSUE_READ=CLSD-7 node repro-round3-fail.mjs \
  && TWG_TEAMS_FAIL=1 node repro-round3-fail.mjs \
  && node repro-round3-fail.mjs
```

## Support

See [Get help](https://developer.atlassian.com/platform/forge/get-help/).
