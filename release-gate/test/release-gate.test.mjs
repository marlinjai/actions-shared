import assert from "node:assert/strict";
import { test } from "node:test";
import { main, stateOf } from "../release-gate.mjs";

const run = (id, conclusion, event = "push") => ({ id, event, status: conclusion ? "completed" : "in_progress", conclusion: conclusion ?? null });
const commit = (message, files = ["src/a.ts"], parent = "P") => ({ commit: { message }, files: files.map((filename) => ({ filename })), parents: [{ sha: parent }] });

/** `runs[sha][file]` is a list of answers, one per poll; the last one repeats. */
async function gate({ runs = {}, commits = {}, env = {}, fail } = {}) {
  let clock = 0;
  const polls = {};
  const lines = [];
  const fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search;
    const bad = fail?.(path, clock);
    if (bad) return { ok: false, status: bad };
    const r = path.match(/workflows\/([^/]+)\/runs\?head_sha=(\w+)/);
    if (r) {
      const key = `${r[2]}/${r[1]}`;
      const answers = runs[r[2]]?.[r[1]] ?? [[]];
      const n = (polls[key] = (polls[key] ?? -1) + 1);
      return { ok: true, status: 200, json: async () => ({ workflow_runs: answers[Math.min(n, answers.length - 1)] }) };
    }
    const c = path.match(/commits\/(\w+)/)[1];
    return { ok: true, status: 200, json: async () => commits[c] ?? commit("feat: x") };
  };
  const code = await main(
    { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "A", WORKFLOWS: "verify.yml", TIMEOUT_MINUTES: "30", ABSENT_MINUTES: "5", ...env },
    { fetch, now: () => clock, sleep: async (ms) => { clock += ms; }, log: (line) => lines.push(line) },
  );
  return { code, text: lines.join("\n"), clock };
}

test("waits for the run and passes when it succeeds", async () => {
  const r = await gate({ runs: { A: { "verify.yml": [[], [run(1)], [run(1)], [run(1, "success")]] } } });
  assert.equal(r.code, 0);
  assert.equal(r.clock, 30_000);
});

for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", "startup_failure"]) {
  test(`a run that ended as ${conclusion} stops the release`, async () => {
    const r = await gate({ runs: { A: { "verify.yml": [[run(1, conclusion)]] } } });
    assert.equal(r.code, 1);
    assert.match(r.text, new RegExp(`::error::.*${conclusion}.*stays live`));
  });
}

test("every named workflow must pass", async () => {
  const both = { "verify.yml": [[run(1, "success")]], "lint.yml": [[run(2)], [run(2, "failure")]] };
  assert.equal((await gate({ runs: { A: both }, env: { WORKFLOWS: "verify.yml\nlint.yml" } })).code, 1);
  both["lint.yml"] = [[run(2)], [run(2, "success")]];
  assert.equal((await gate({ runs: { A: both }, env: { WORKFLOWS: "verify.yml, lint.yml" } })).code, 0);
});

test("the newest run counts, a pull request run never does", () => {
  assert.equal(stateOf([run(1, "failure"), run(2, "success")]), "success");
  assert.equal(stateOf([run(3, "failure"), run(2, "success")]), "failure");
  assert.equal(stateOf([run(1, "success"), run(2)]), "running");
  assert.equal(stateOf([run(9, "success", "pull_request")]), "absent");
  assert.equal(stateOf([run(4, "failure"), run(5, "success", "workflow_dispatch")]), "success");
});

test("a run that never starts stops the release after the grace time", async () => {
  const r = await gate();
  assert.equal(r.code, 1);
  assert.equal(r.clock, 300_000);
  assert.match(r.text, /never started/);
});

test("tests that never finish stop the release at the time limit", async () => {
  const r = await gate({ runs: { A: { "verify.yml": [[run(1)]] } } });
  assert.equal(r.code, 1);
  assert.match(r.text, /did not finish within 30 minutes/);
});

test("a Markdown commit that skipped the tests is judged by its parent", async () => {
  const commits = { A: commit("chore(roadmap): export [skip ci]", ["ROADMAP.md"], "B"), B: commit("docs [skip ci]", ["docs/x.md"], "C"), C: commit("feat: y") };
  assert.equal((await gate({ commits, runs: { C: { "verify.yml": [[run(1, "success")]] } } })).code, 0);
  assert.equal((await gate({ commits, runs: { C: { "verify.yml": [[run(1, "failure")]] } } })).code, 1);
});

test("code that skipped the tests is never released on its parent's result", async () => {
  const runs = { B: { "verify.yml": [[run(1, "success")]] } };
  const r = await gate({ commits: { A: commit("fix [skip ci]", ["ROADMAP.md", "src/a.ts"], "B") }, runs });
  assert.equal(r.code, 1);
  assert.match(r.text, /changes more than Markdown/);
  const renamed = { commit: { message: "x [skip ci]" }, files: [{ filename: "a.md", previous_filename: "a.ts" }], parents: [{ sha: "B" }] };
  assert.equal((await gate({ commits: { A: renamed }, runs })).code, 1);
  assert.equal((await gate({ commits: { A: commit("x [skip ci]", [], "B") }, runs })).code, 1);
});

test("a by-hand test run on a commit that skipped the tests counts", async () => {
  const r = await gate({ commits: { A: commit("fix [skip ci]") }, runs: { A: { "verify.yml": [[run(1, "success", "workflow_dispatch")]] } } });
  assert.equal(r.code, 0);
});

test("a short API outage is waited out, a lasting one stops the release", async () => {
  const runs = { A: { "verify.yml": [[run(1, "success")]] } };
  assert.equal((await gate({ runs, fail: (_, clock) => clock < 30_000 && 502 })).code, 0);
  const r = await gate({ runs, fail: () => 502 });
  assert.equal(r.code, 1);
  assert.match(r.text, /could not be confirmed/);
});

test("a wrong workflow name or a missing permission stops at once", async () => {
  const r = await gate({ fail: () => 404 });
  assert.equal(r.code, 1);
  assert.equal(r.clock, 0);
  assert.match(r.text, /actions: read/);
});

test("no workflow named, or a limit that is no number, stops the release", async () => {
  assert.equal((await gate({ env: { WORKFLOWS: " \n" } })).code, 1);
  assert.equal((await gate({ env: { TIMEOUT_MINUTES: "soon" } })).code, 1);
});
