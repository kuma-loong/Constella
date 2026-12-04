import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const repository = "https://github.com/kuma-loong/Constella";
const stableTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function buildVersion() {
  const [archivedCommit, refs = ""] = readFileSync(new URL("./build-revision", import.meta.url), "utf8").trim().split("\n");
  let commit = archivedCommit;
  let tags;
  if (/^[a-f0-9]{40,64}$/.test(archivedCommit)) {
    tags = refs.split(", ").filter(ref => ref.startsWith("tag: ")).map(ref => ref.slice(5));
  } else {
    const git = (...args) => execFileSync("git", args, {
      cwd: new URL(".", import.meta.url), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    try {
      commit = git("rev-parse", "HEAD");
      tags = git("status", "--porcelain") ? [] : git("tag", "--points-at", "HEAD").split("\n");
    } catch {
      return { label: "dev", url: null };
    }
  }
  const tag = tags.filter(tag => stableTag.test(tag)).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  return tag
    ? { label: tag, url: repository + "/releases/tag/" + tag }
    : { label: "dev@" + commit.slice(0, 6), url: repository + "/commit/" + commit };
}
