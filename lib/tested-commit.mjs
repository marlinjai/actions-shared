// Which test run speaks for a commit. Shared by ci-gate and release-gate.

const SKIP_CI = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:\s*true/im;
const DOCS_ONLY = /\.md$/i;
const EVENTS = new Set(["push", "workflow_dispatch", "merge_group"]);
const MAX_SKIPPED_COMMITS = 20;

/** A verdict, as opposed to an API error that may pass. */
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
