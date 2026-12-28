import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bump, latestTag, nextVersion, parseCommits } from "./next-version";
import { planRelease } from "./plan";

test("latestTag picks the highest vX.Y.Z and ignores other tags (#48/AC-1)", () => {
  assert.equal(latestTag(["v1.4.0", "v1.10.0", "v1.9.3", "nightly", "v2.0.0-rc.1", "1.11.0"]), "v1.10.0");
  assert.equal(latestTag([]), undefined);
});

test("only fix, docs and chore commits bump patch (#48/AC-1)", () => {
  assert.equal(bump([{ subject: "fix(x): a", body: "" }, { subject: "docs: b", body: "" }]), "patch");
  assert.equal(nextVersion("v1.7.0", [{ subject: "chore: c", body: "" }]), "1.7.1");
});

test("any feat commit bumps minor and resets patch (#48/AC-1)", () => {
  assert.equal(nextVersion("v1.7.3", [{ subject: "fix: a", body: "" }, { subject: "feat(review): b (#40)", body: "" }]), "1.8.0");
});

test("a ! after the type or a BREAKING CHANGE footer bumps major (#48/AC-1)", () => {
  assert.equal(nextVersion("v1.7.3", [{ subject: "feat(api)!: drop v0", body: "" }]), "2.0.0");
  assert.equal(nextVersion("v1.7.3", [{ subject: "fix!: rename flag", body: "" }]), "2.0.0");
  assert.equal(nextVersion("v1.7.3", [{ subject: "feat: x", body: "Some text.\n\nBREAKING CHANGE: the CLI flag --pr is gone" }]), "2.0.0");
  assert.equal(nextVersion("v1.7.3", [{ subject: "fix: x", body: "BREAKING-CHANGE: same" }]), "2.0.0");
});

test("a ! or BREAKING CHANGE that is not in conventional position does not bump major (#48/AC-1)", () => {
  assert.equal(nextVersion("v1.7.3", [{ subject: "fix: handle ! in titles", body: "mentions breaking change in prose" }]), "1.7.4");
});

test("no commits since the tag gives no version (#48/AC-1)", () => {
  assert.equal(nextVersion("v1.7.0", []), undefined);
});

test("no tag yet starts from 0.0.0 (#48/AC-1)", () => {
  assert.equal(nextVersion(undefined, [{ subject: "feat: first", body: "" }]), "0.1.0");
});

test("parseCommits splits git log records into subject and body (#48/AC-1)", () => {
  const raw = "feat: a\x1fbody line\n\x1e\nfix: b\x1f\x1e\n";
  assert.deepEqual(parseCommits(raw), [
    { subject: "feat: a", body: "body line" },
    { subject: "fix: b", body: "" },
  ]);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
}

function repoWith(commits: string[], tagAfter: number): string {
  const dir = mkdtempSync(join(tmpdir(), "next-version-"));
  git(dir, "init", "-q", "-b", "main");
  commits.forEach((subject, index) => {
    git(dir, "commit", "-q", "--allow-empty", "-m", subject);
    if (index === tagAfter) git(dir, "tag", "v1.7.0");
  });
  return dir;
}

test("planRelease computes the next version from the latest reachable tag (#48/AC-1)", () => {
  const dir = repoWith(["feat: old", "feat(code-review): new (#40)", "docs: d (#41)", "chore: c (#47)"], 0);
  try {
    assert.deepEqual(planRelease(dir), { skip: false, version: "1.8.0", major: "1", previous: "v1.7.0" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("planRelease refuses a version whose tag already exists elsewhere (#48/AC-4)", () => {
  const dir = repoWith(["feat: old", "fix: new"], 0);
  try {
    // v1.7.1 sits on a side branch, so it is not reachable from main's HEAD.
    git(dir, "checkout", "-q", "-b", "side", "HEAD~1");
    git(dir, "commit", "-q", "--allow-empty", "-m", "fix: side");
    git(dir, "tag", "v1.7.1");
    git(dir, "checkout", "-q", "main");
    assert.throws(() => planRelease(dir), /v1\.7\.1 already exists/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("planRelease is a no-op when HEAD already carries a vX.Y.Z tag (#48/AC-4)", () => {
  const dir = repoWith(["feat: old", "fix: new"], 1);
  try {
    assert.deepEqual(planRelease(dir), { skip: true, reason: "HEAD is already tagged v1.7.0" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
