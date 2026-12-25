// Names each version tag on GitHub that is newer than the newest published release: a version
// that was tagged but that nobody can install.
//
//   node tools/release_check.mjs
//
// Exits 1 when it names a tag, and 2 when GitHub cannot be read.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const VERSION_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

const partsOf = (tag) => VERSION_TAG.exec(tag)?.slice(1).map(Number) ?? null;

function compareVersions(a, b) {
  const [left, right] = [partsOf(a), partsOf(b)];
  const i = left.findIndex((part, at) => part !== right[at]);
  return i === -1 ? 0 : left[i] - right[i];
}

/**
 * The version tags newer than the newest published one, oldest first. An older tag with no
 * release is left out, since a later release already carries its changes.
 */
export function unpublishedTags(tags, published) {
  const newest = published.filter(partsOf).sort(compareVersions).at(-1);
  return tags.filter(partsOf).filter((tag) => !newest || compareVersions(tag, newest) > 0).sort(compareVersions);
}

const linesFrom = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
    .split(/\r?\n/).filter(Boolean);

function main() {
  const tags = linesFrom("api", "--paginate", "repos/{owner}/{repo}/git/matching-refs/tags/v", "--jq", ".[].ref")
    .map((ref) => ref.replace("refs/tags/", ""));
  const published = linesFrom("release", "list", "--exclude-drafts", "--limit", "1000",
    "--json", "tagName", "--jq", ".[].tagName");
  const found = unpublishedTags(tags, published);
  for (const tag of found) console.log(`${tag} is tagged but has no published release`);
  if (found.length) process.exitCode = 1;
  else console.log("The newest version tag has a published release");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`GitHub could not be read: ${error.message}`);
    process.exitCode = 2;
  }
}
