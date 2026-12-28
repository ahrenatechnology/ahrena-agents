import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { latestTag, nextVersion, parseCommits } from "./next-version";

export type ReleasePlan =
  | { skip: true; reason: string }
  | { skip: false; version: string; major: string; previous: string | undefined };

function git(dir: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

function lines(output: string): string[] {
  return output.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

/** Plans the release of `dir`'s HEAD: the next version, or a skip when there is nothing to release. */
export function planRelease(dir: string): ReleasePlan {
  const onHead = latestTag(lines(git(dir, ["tag", "--points-at", "HEAD"])));
  if (onHead !== undefined) return { skip: true, reason: `HEAD is already tagged ${onHead}` };

  const previous = latestTag(lines(git(dir, ["tag", "--merged", "HEAD"])));
  const range = previous === undefined ? "HEAD" : `${previous}..HEAD`;
  const commits = parseCommits(git(dir, ["log", "--format=%s%x1f%b%x1e", range]));
  const version = nextVersion(previous, commits);
  if (version === undefined) return { skip: true, reason: `no commits since ${previous ?? "the first commit"}` };

  const tag = `v${version}`;
  if (lines(git(dir, ["tag", "--list", tag])).includes(tag)) {
    throw new Error(`${tag} already exists but is not reachable from HEAD`);
  }
  return { skip: false, version, major: version.split(".")[0] ?? "", previous };
}

function toOutputLines(plan: ReleasePlan): string {
  if (plan.skip) return "skip=true\nversion=\nmajor=\nprevious=\n";
  return `skip=false\nversion=${plan.version}\nmajor=${plan.major}\nprevious=${plan.previous ?? ""}\n`;
}

function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
}

if (isEntryPoint()) {
  const plan = planRelease(process.cwd());
  const output = toOutputLines(plan);
  const target = process.env.GITHUB_OUTPUT;
  if (target === undefined || target === "") process.stdout.write(output);
  else appendFileSync(target, output);
  if (plan.skip) process.stderr.write(`release skipped: ${plan.reason}\n`);
}
