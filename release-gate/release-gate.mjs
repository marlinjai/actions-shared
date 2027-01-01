// release-gate: holds a release until the tests of exactly this commit passed.
//
// It waits for the newest push (or by-hand) run of each named workflow on the
// commit and passes only when every one of them concluded `success`. A failed,
// cancelled or missing run stops the release, and so does an API that keeps
// failing: whatever it cannot prove counts as not tested (it fails closed).

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SKIP_CI = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:\s*true/im;
const DOCS_ONLY = /\.(md|mdx)$/i;
const EVENTS = new Set(["push", "workflow_dispatch", "merge_group"]);
const MAX_SKIPPED_COMMITS = 20;
const MAX_ERRORS_IN_A_ROW = 6;

export class GateError extends Error {}

/** The state of one workflow on one commit, from the API's list of its runs. */
export function stateOf(runs) {
  const own = runs.filter((run) => EVENTS.has(run.event)).sort((a, b) => b.id - a.id);
  if (own.length === 0) return "absent";
  return own[0].status === "completed" ? own[0].conclusion : "running";
}

/**
 * The commit whose tests speak for `sha`. GitHub starts no workflow for a push
 * whose commit says [skip ci], so such a commit has no tests of its own. When
 * it changed nothing but Markdown, its parent's tests count; otherwise nothing
 * proves it and the release stops.
 */
export async function testedCommit(api, sha) {
  let current = sha;
  for (let i = 0; i < MAX_SKIPPED_COMMITS; i++) {
    const commit = await api(`/commits/${current}`);
    if (!SKIP_CI.test(commit.commit.message)) return current;
    const files = commit.files ?? [];
    // The API lists at most 300 files of a commit.
    if (files.length === 0 || files.length >= 300 || !files.every((f) => DOCS_ONLY.test(f.filename) && (!f.previous_filename || DOCS_ONLY.test(f.previous_filename)))) {
      throw new GateError(`${current} asked to skip the tests but changes more than Markdown, so nothing tested it. Run the test workflow on it by hand, then this release again.`);
    }
    const parent = commit.parents[0]?.sha;
    if (!parent) throw new GateError(`${current} skipped the tests and has no parent commit.`);
    current = parent;
  }
  throw new GateError(`More than ${MAX_SKIPPED_COMMITS} commits in a row skipped the tests.`);
}

export async function gate({ api, sha, workflows, timeoutMs, absentMs, sleep, now, log }) {
  if (workflows.length === 0) throw new GateError("No test workflow was named: nothing would be proven.");
  const start = now();
  let errors = 0;
  const attempt = async (call) => {
    for (;;) {
      try {
        const result = await call();
        errors = 0;
        return result;
      } catch (error) {
        if (error instanceof GateError) throw error;
        errors += 1;
        log(`GitHub API: ${error.message} (${errors} in a row)`);
        if (errors >= MAX_ERRORS_IN_A_ROW || now() - start >= timeoutMs) {
          throw new GateError(`The GitHub API kept failing (${error.message}), so the tests could not be confirmed.`);
        }
        await sleep(10_000);
      }
    }
  };
  // A by-hand test run on the commit itself counts before its parent is asked.
  const runsOf = (commit, file) =>
    attempt(() => api(`/actions/workflows/${encodeURIComponent(file)}/runs?head_sha=${commit}&per_page=100`));
  const commitFor = new Map();
  let last = "";
  for (;;) {
    const states = new Map();
    for (const file of workflows) {
      let state = stateOf((await runsOf(sha, file)).workflow_runs);
      if (state === "absent") {
        if (!commitFor.has(file)) commitFor.set(file, await attempt(() => testedCommit(api, sha)));
        const tested = commitFor.get(file);
        if (tested !== sha) state = stateOf((await runsOf(tested, file)).workflow_runs);
      }
      states.set(file, state);
    }
    const summary = [...states].map(([file, state]) => `${file}: ${state}`).join(", ");
    const waited = now() - start;
    if (summary !== last) log(`${summary} (${Math.round(waited / 1000)}s)`);
    last = summary;
    for (const [file, state] of states) {
      if (!["success", "running", "absent"].includes(state)) {
        throw new GateError(`${file} ended as "${state}" for ${sha}: not released. The version that is live stays live.`);
      }
      if (state === "absent" && waited >= absentMs) {
        throw new GateError(`${file} never started for ${sha}: not released. Does it run on every push to this branch?`);
      }
    }
    if ([...states.values()].every((state) => state === "success")) return summary;
    if (waited >= timeoutMs) throw new GateError(`The tests did not finish within ${Math.round(timeoutMs / 60_000)} minutes (${summary}): not released.`);
    await sleep(10_000);
  }
}

export function githubApi({ token, repository, base, fetch }) {
  return async (path) => {
    const response = await fetch(`${base}/repos/${repository}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404 || response.status === 401) {
      throw new GateError(`GitHub answered ${response.status} for ${path}: the workflow file name is wrong, or the job lacks \`actions: read\` and \`contents: read\`.`);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
    return response.json();
  };
}

const minutes = (value, name) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new GateError(`${name} must be a number of minutes above 0, not "${value}".`);
  return number * 60_000;
};

export async function main(env, overrides = {}) {
  const log = overrides.log ?? console.log;
  try {
    const summary = await gate({
      api: githubApi({ token: env.GITHUB_TOKEN, repository: env.GITHUB_REPOSITORY, base: env.GITHUB_API_URL ?? "https://api.github.com", fetch: overrides.fetch ?? fetch }),
      sha: env.COMMIT || env.GITHUB_SHA,
      workflows: (env.WORKFLOWS ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
      timeoutMs: minutes(env.TIMEOUT_MINUTES, "timeout-minutes"),
      absentMs: minutes(env.ABSENT_MINUTES, "absent-minutes"),
      sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      now: overrides.now ?? Date.now,
      log,
    });
    log(`::notice::Tests passed, the release may go ahead (${summary}).`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `**release-gate**: released after ${summary}\n`);
    return 0;
  } catch (error) {
    log(`::error::${error.message}`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `**release-gate**: NOT released. ${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.env);
