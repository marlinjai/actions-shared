// release-gate: holds a release until the tests of exactly this commit passed.
//
// It waits for the newest push (or by-hand) run of each named workflow on the
// commit and passes only when every one of them concluded `success`. A failed,
// cancelled or missing run stops the release, and so does an API that keeps
// failing: whatever it cannot prove counts as not tested (it fails closed).

import { appendFileSync } from "node:fs";
import { GateError, stateOf, testedCommit } from "../lib/tested-commit.mjs";

const POLL_MS = 20_000;
const MAX_ERRORS_IN_A_ROW = 6;
const EVENTS_OF_A_RELEASE = new Set(["push", "workflow_dispatch", "workflow_run"]);
// How GitHub names the step of a caller that gives it no name of its own.
const GATE_STEP = "actions-shared/release-gate@";

export async function gate({ api, sha, releaseWorkflow, runId, branch, workflows, timeoutMs, absentMs, sleep, now, log }) {
  if (workflows.length === 0) throw new GateError("No test workflow was named: nothing would be proven.");
  if (!releaseWorkflow) throw new GateError("GITHUB_WORKFLOW_REF is missing, so a newer release could not be ruled out.");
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
        if ((errors >= MAX_ERRORS_IN_A_ROW && !error.retryMs) || now() - start >= timeoutMs) {
          throw new GateError(`The GitHub API kept failing (${error.message}), so the tests could not be confirmed.`);
        }
        // A rate limit says how long it lasts; waiting less only prolongs it.
        await sleep(Math.min(error.retryMs ?? 10_000, Math.max(timeoutMs - (now() - start), 0)));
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
    if ([...states.values()].every((state) => state === "success")) {
      await attempt(() => refuseOlder({ api, sha, releaseWorkflow, runId, branch }));
      return summary;
    }
    if (waited >= timeoutMs) throw new GateError(`The tests did not finish within ${Math.round(timeoutMs / 60_000)} minutes (${summary}): not released.`);
    await sleep(POLL_MS);
  }
}

/**
 * Refuses to put an older commit back in place of a newer one, which a rerun of
 * an old release would do. Every newer commit has a run with a higher id. It was
 * released once its gate step succeeded, whatever became of the jobs after it; a
 * green run whose release was skipped released nothing.
 */
export async function refuseOlder({ api, sha, releaseWorkflow, runId, branch }) {
  const { workflow_runs: runs } = await api(`/actions/workflows/${encodeURIComponent(releaseWorkflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=50`);
  for (const run of runs) {
    if (!(run.id > Number(runId)) || run.head_sha === sha || !EVENTS_OF_A_RELEASE.has(run.event)) continue;
    const { jobs } = await api(`/actions/runs/${run.id}/jobs?per_page=100`);
    const released = jobs.some((job) => (job.steps ?? []).some((step) => step.name.includes(GATE_STEP) && step.conclusion === "success"));
    if (!released) continue;
    const { status } = await api(`/compare/${sha}...${run.head_sha}`);
    if (status === "ahead") {
      throw new GateError(`${run.head_sha} is newer than ${sha} and already released: not released. To go back, revert the change on the branch, or pick the older image on the server.`);
    }
  }
}

export function githubApi({ token, repository, base, fetch, now }) {
  return async (path) => {
    const response = await fetch(`${base}/repos/${repository}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    const header = (name) => response.headers?.get(name);
    const body = response.status === 403 ? await response.text().catch(() => "") : "";
    const limited = response.status === 429 || (response.status === 403 && (header("retry-after") || header("x-ratelimit-remaining") === "0" || /rate limit/i.test(body)));
    if (limited) {
      const seconds = Number(header("retry-after")) || Number(header("x-ratelimit-reset")) - now() / 1000 || 60;
      throw Object.assign(new Error(`rate limited (HTTP ${response.status})`), { retryMs: Math.max(seconds, 1) * 1000 + 1000 });
    }
    if ([401, 403, 404].includes(response.status)) {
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
      api: githubApi({ token: env.GITHUB_TOKEN, repository: env.GITHUB_REPOSITORY, base: env.GITHUB_API_URL ?? "https://api.github.com", fetch: overrides.fetch ?? fetch, now: overrides.now ?? Date.now }),
      sha: env.GITHUB_SHA,
      // owner/repo/.github/workflows/deploy.yml@refs/heads/main
      releaseWorkflow: (env.GITHUB_WORKFLOW_REF ?? "").split("@")[0].split("/").pop(),
      runId: env.GITHUB_RUN_ID,
      branch: env.GITHUB_REF_NAME ?? "",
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
