# actions-shared

Public reusable GitHub Actions workflows shared across `marlinjai/*` and `Lola-Stories/*` repos.

This repository exists because GitHub does not allow cross-repo reusable workflows between private repos owned by a personal account, even with `access_level: user` on the source repo. Hosting the workflow here (public) sidesteps that restriction without exposing operational configuration.

## Workflows

### `coolify-deploy-verify.yml`

Brackets a Coolify deploy webhook (called with `POST`, which Coolify now requires: a `GET` answers `405 This endpoint has changed to a POST request.`) with GitHub Deployments API status transitions and a retry-curl smoke test against the public health URL. Closes silent-failure deploys (green CI, green Coolify, stale site). When the webhook response includes a `deployment_uuid` and the Coolify token can read deployments, it waits for Coolify to report the triggered deployment as `finished` (up to `deploy_timeout_seconds`) and fails at once on `failed`/`error`/`cancelled-by-force`. If the response lacks a `deployment_uuid` or the lookup returns HTTP 401/403, it skips that status gate (with a warning) and only the health URL is checked, so a stale healthy container can pass. Either way it then retries the public health URL for up to `max_wait_seconds`.

**Caller pattern:**

```yaml
deploy-verify:
  needs: build-and-push
  uses: marlinjai/actions-shared/.github/workflows/coolify-deploy-verify.yml@v1
  with:
    health_url: https://example.com/api/health
    environment: production           # or production-<service> for multi-service repos
    # max_wait_seconds: 80            # optional, health retry window after Coolify reports finished
    # deploy_timeout_seconds: 900     # optional, wait for Coolify to finish the deployment
  secrets:
    coolify_webhook: ${{ secrets.COOLIFY_WEBHOOK }}
    coolify_token:   ${{ secrets.COOLIFY_TOKEN }}
```

**Inputs:**

| Input | Required | Default | Notes |
|-------|----------|---------|-------|
| `health_url` | yes | none | No fallback to `/`. Forces the caller to specify a real health endpoint. |
| `environment` | yes | none | GitHub Deployments environment. Use `production-<service>` in multi-service repos so Vercel and Coolify histories don't mix. |
| `max_wait_seconds` | no | 80 | Health retry window, starts after Coolify reports the deployment finished, or immediately when the status gate is skipped. Bump per-app if cold starts exceed budget. |
| `deploy_timeout_seconds` | no | 900 | How long to wait for Coolify to take the deployment from queued to finished. Raised from 360 on 2026-10-23: lone deploys take 35s to 2.5min, but deploys dispatched together share one server and took 7 to 9 minutes, so four green deploys were reported red. When the status gate runs, Coolify's own `failed` status still fails the job immediately; when it is skipped (no `deployment_uuid`, or a token that cannot read deployments) this input has no effect. |

**Secrets:**

| Secret | Notes |
|--------|-------|
| `coolify_webhook` | Coolify deploy webhook URL. |
| `coolify_token` | Coolify API bearer token. |

## Actions

### `roadmap-check`

The root `ROADMAP.md` is the only index of open work in a repo; plan files are the only place content lives. This composite action fails the build when the two disagree, so an open item can never quietly live nowhere or in two places. The rule it enforces is written up in the knowledge-base document-lifecycle standard ("Open work has one home").

**Rules** (every violation is printed in one run, so one edit clears them):

1. Every plan link on the roadmap points at a file that exists.
2. An open line (`- [ ]`) never links a plan whose status is completed, archived or rejected.
3. A plan with status decided or in-progress is linked from at least one open line, or from a plan that is. A repo with live plans and no `ROADMAP.md` fails here; a repo with neither is skipped with a notice.
4. Every open line carries a last-confirmed date `(YYYY-MM-DD)` (the last such token in the item wins, so wrapped bullets are fine).
5. An open line older than `max-age` days, and an unlinked draft plan whose frontmatter `date` is older than `max-age` days, are stale. By default (`stale: warn`, since 2026-12-13) a stale item is a warning annotation and the run still passes, so an old line never blocks unrelated pull requests; `stale: fail` makes it fail like the other rules. A warning never hides a real failure: the run fails on rules 1 to 4 and 6 either way.
6. A plan's `status`, when present, is one of draft, decided, in-progress, completed, archived, rejected. A missing status reads as draft; a plan with neither status nor date fails.

Only checkbox lines are items; prose, headings and tables are ignored, so a roadmap in another style needs no rewrite. Plans are discovered in `docs/plans`, `plans`, `docs/superpowers`, `docs/specs`, `docs/research` and `docs/decisions`. Files whose frontmatter `type` is handover, documentation, readme, roadmap or changelog are never checked.

**Caller pattern** (run on pull requests and on pushes to the default branch):

```yaml
roadmap-check:
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - uses: marlinjai/actions-shared/roadmap-check@roadmap-check-v1
      with:
        max-age: 30              # optional, default 30; lumitra-studio uses 14
        # stale: warn           # optional, warn (default) or fail
        # plans-dir: "plans"     # optional, space/comma separated; default is the six folders above
        # roadmap: ROADMAP.md    # optional
```

**Inputs:**

| Input | Required | Default | Notes |
|-------|----------|---------|-------|
| `max-age` | no | 30 | Days an open line or an unlinked draft may go without being re-confirmed. |
| `stale` | no | `warn` | What a stale item does: `warn` reports a warning annotation and passes, `fail` fails the run. |
| `plans-dir` | no | the six default folders | Override when a repo keeps plans elsewhere (knowledge-base passes `plans`). |
| `roadmap` | no | `ROADMAP.md` | Path relative to the repo root. |
| `working-directory` | no | `.` | Repo root to check. |

**Local run** (same script, no npm publish involved):

```sh
# the package has a single bin, so npx runs it without naming it:
npx --yes github:marlinjai/actions-shared#roadmap-check-v1 --root . --max-age 30
# or, with a checkout of this repo:
node ~/software-dev/actions-shared/roadmap-check/check-roadmap.mjs --root . --max-age 30
```

Tests: `npm test` (node:test, fixtures built in temp dirs, one case per rule).

### `ci-gate`

Decides whether a workflow's heavy jobs (test suites, builds, browsers) have anything to prove on this run, so they are skipped when they cannot find anything and run in full whenever there is doubt. Written for the GitHub Actions bill (knowledge-base plan `plans/2026-09-24-self-hosted-github-runner.md`): about a fifth of pull requests only touch docs, and every merge used to run the full suite a second time on main.

**Rules**, in order:

1. **Path filter.** On a pull request the changed files are the pull request's; on a push they are the pushed range. With `only-paths`, heavy is false unless a changed file matches. With `ignore-paths`, heavy is false when every changed file matches (a docs-only change). Given together, a change must hit `only-paths` and must not consist entirely of `ignore-paths` files. An empty or unreadable change list is heavy. On a push to the default branch a skip also needs a passed run of this workflow on the commit before the push: docs on top of a failed or still running commit prove nothing, and releases wait for this run.
2. **Verified push** (`skip-verified-push: true`, pushes to the default branch only). Heavy is false when the pushed commit came from a merged pull request whose head has the same tree, main before the merge is an ancestor of that head (main did not move underneath the pull request run), and a run of this same workflow for that head on the `pull_request` event succeeded. That run already tested exactly this code against exactly this main. Otherwise the push runs in full, and the reason says why.
3. Anything else is heavy: `workflow_dispatch`, schedules, other branches.

A renamed file counts under both its old and new name, so moving code into `docs/` is not a docs-only change. It **fails open**: an API error, a request that takes longer than 15 seconds, or API calls exceeding a 60 second total print a warning and report heavy, because a skipped test that should have run is the one outcome that looks like success. Globs match the whole path from the repo root: `*` stays in one segment, `**` crosses segments, `**/` also matches zero segments.

**Caller pattern.** Put the gate in the job that already runs `roadmap-check`, so it costs no extra job, and gate the heavy jobs on its output:

```yaml
jobs:
  gate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
      actions: read
    outputs:
      heavy: ${{ steps.docs.outputs.heavy }}
    steps:
      - uses: actions/checkout@v4
      - uses: marlinjai/actions-shared/roadmap-check@roadmap-check-v1
      - id: docs
        uses: marlinjai/actions-shared/ci-gate@ci-gate-v1
        with:
          ignore-paths: |
            docs/**
            **/*.md
          skip-verified-push: true

  test:
    needs: gate
    if: needs.gate.outputs.heavy == 'true'
    runs-on: ubuntu-latest
    steps: [...]
```

A skipped job reports as skipped, which GitHub counts as passing for a required check. A rollup job that tests `needs.<job>.result == 'success'` must also accept `skipped` when the gate said so.

**Inputs:**

| Input | Required | Default | Notes |
|-------|----------|---------|-------|
| `ignore-paths` | no | none | Globs, newline or comma separated. All changed files match: skip. |
| `only-paths` | no | none | Globs. No changed file matches: skip. Combines with `ignore-paths`. |
| `skip-verified-push` | no | `false` | Rule 2. |
| `name` | no | none | Label in the step summary when a job runs the gate more than once. |
| `token` | no | `github.token` | Needs `contents: read`, `pull-requests: read`, `actions: read`. |

**Outputs:** `heavy` (`'true'` or `'false'`) and `reason` (one line).

Tests: `npm test` (node:test with a fake GitHub API, one case per rule and per way a push can fail verification).

## release-gate

Nothing goes live until the tests of exactly that commit passed (decided by Marlin on 2027-01-01, knowledge-base `docs/plans/2027-01-01-release-only-after-tests.md`). The job waits for the named test workflows on the pushed commit, then makes the image built from it the one the server pulls. When a test run failed, was cancelled, never started or cannot be read, the job fails and the live version stays live. It fails closed: whatever it cannot prove counts as not tested.

**Caller pattern.** Build and test side by side, release after both:

```yaml
on:
  push:
    branches: [main]

# One release at a time and in order, so an older commit never replaces a newer one.
concurrency:
  group: deploy-production
  cancel-in-progress: false

jobs:
  build:
    # pushes ONLY ghcr.io/owner/app:${{ github.sha }}, never :latest
  release-gate:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      actions: read
      contents: read
      packages: write
    steps:
      - uses: marlinjai/actions-shared/release-gate@release-gate-v1
        with:
          workflows: verify.yml
          image: ghcr.io/owner/app
  deploy-verify:
    needs: release-gate
    uses: marlinjai/actions-shared/.github/workflows/coolify-deploy-verify.yml@v1
```

The build must not push the tag the server pulls (`latest`): a restart would otherwise start an image nobody tested. Each named workflow must run on every push to the default branch, without a path filter that could leave a deployed commit untested.

Leave the step without a `name`: the action finds earlier releases by the name GitHub gives it. An older commit is refused once a newer one was released, so rerunning an old release cannot bring it back. To go back, revert on the branch or pick the older image on the server.

A commit marked `[skip ci]` starts neither tests nor a release; a release started by hand on it needs an answer all the same. When it changed only Markdown, its parent's tests count; otherwise the gate stops it. A test run started by hand on the commit counts as well.

| Input | Required | Default | Meaning |
| --- | --- | --- | --- |
| `workflows` | yes | | File names of the test workflows, newline- or comma-separated. |
| `image` | no | none | Image without a tag, in lower case; `<image>:<commit>` gets `promote-tag`. |
| `promote-tag` | no | `latest` | The tag the server pulls. |
| `timeout-minutes` | no | `30` | How long to wait for the tests. |
| `absent-minutes` | no | `5` | How long a test run may take to appear. |
| `token` | no | `github.token` | Needs `actions: read`, `contents: read`, and `packages: write` with `image`. |

## Versioning

Callers always pin to a version tag (`@v1`, `@v2`). Never `@main`. Breaking changes ship as new tags; current callers stay on the old tag until they migrate.

- `v1` (the deploy-verify workflow) is additive-only. `v1.2.0` raises the `deploy_timeout_seconds` default from 360 to 900 and `v1` moves forward to it. `v1.2.1` sends the webhook as `POST` (Coolify 4.7.5 refuses `GET` with HTTP 405) and reports Coolify's error message in the failure annotation. `v1.2.2` pins the two Deployments actions by commit and records each Deployment against the commit the run is for (`github.sha`), not the branch tip at the time.
- `ci-gate-v1` is the tag for the ci-gate action, same rules as roadmap-check: additive fixes move it forward, a change to its rules or inputs gets `ci-gate-v2`.
- `roadmap-check-v1` is the tag for the roadmap-check action. It moves forward with additive fixes; a breaking change to its rules or inputs gets `roadmap-check-v2`. The two tag families move independently, so a check fix never touches deploy-verify consumers.
- A breaking change (renaming inputs, removing inputs, restructuring the lifecycle) gets a new major tag and a per-caller migration.

## Related

- Plan: [`marlinjai/infra/plans/2026-04-20-canonical-cicd-pattern.md`](https://github.com/marlinjai/infra)
- Pattern doc: [`marlinjai/infra/docs/public/ci-cd-pattern.md`](https://github.com/marlinjai/infra)
- `release-gate-v1` (the release-gate action) follows the same additive-only rule.
