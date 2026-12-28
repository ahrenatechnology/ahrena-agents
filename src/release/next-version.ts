export interface Commit {
  subject: string;
  body: string;
}

export type Bump = "major" | "minor" | "patch";

interface Version {
  major: number;
  minor: number;
  patch: number;
}

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const BREAKING_SUBJECT = /^[a-z]+(\([^)]*\))?!:/i;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:/m;
const FEAT_SUBJECT = /^feat(\([^)]*\))?!?:/i;

function parseTag(tag: string): Version | undefined {
  const match = RELEASE_TAG.exec(tag);
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareVersions(left: Version, right: Version): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/** The highest vX.Y.Z tag among `tags`, or undefined when none is a release tag. */
export function latestTag(tags: readonly string[]): string | undefined {
  let best: { tag: string; version: Version } | undefined;
  for (const tag of tags) {
    const version = parseTag(tag);
    if (version !== undefined && (best === undefined || compareVersions(version, best.version) > 0)) {
      best = { tag, version };
    }
  }
  return best?.tag;
}

function isBreaking(commit: Commit): boolean {
  return BREAKING_SUBJECT.test(commit.subject) || BREAKING_FOOTER.test(commit.body);
}

/** The conventional-commit bump the commits call for. */
export function bump(commits: readonly Commit[]): Bump {
  if (commits.some(isBreaking)) return "major";
  if (commits.some((commit) => FEAT_SUBJECT.test(commit.subject))) return "minor";
  return "patch";
}

function applyBump(version: Version, kind: Bump): Version {
  if (kind === "major") return { major: version.major + 1, minor: 0, patch: 0 };
  if (kind === "minor") return { major: version.major, minor: version.minor + 1, patch: 0 };
  return { major: version.major, minor: version.minor, patch: version.patch + 1 };
}

/** The version after `previous` (a vX.Y.Z tag, or undefined for 0.0.0), or undefined when there are no commits. */
export function nextVersion(previous: string | undefined, commits: readonly Commit[]): string | undefined {
  if (commits.length === 0) return undefined;
  const base = previous === undefined ? { major: 0, minor: 0, patch: 0 } : parseTag(previous);
  if (base === undefined) throw new Error(`${previous} is not a vX.Y.Z tag`);
  const next = applyBump(base, bump(commits));
  return `${next.major}.${next.minor}.${next.patch}`;
}

/** Parses `git log --format=%s%x1f%b%x1e` output into commits. */
export function parseCommits(raw: string): Commit[] {
  return raw
    .split("\x1e")
    .map((record) => record.trim())
    .filter((record) => record.length > 0)
    .map((record) => {
      const [subject = "", body = ""] = record.split("\x1f");
      return { subject: subject.trim(), body: body.trim() };
    });
}
