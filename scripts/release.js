"use strict";
// Release helper. Two steps, so main only changes through pull requests:
//
//   pnpm release:prepare [patch|minor|major]
//     From an up-to-date main: bumps package.json, moves [Unreleased] in
//     CHANGELOG.md to a dated section, commits on branch release/vX.Y.Z and
//     pushes it. Open a PR from the printed link and merge it once CI is green.
//
//   pnpm release:tag
//     From main after the merge: tags vX.Y.Z (version from package.json) and
//     pushes only the tag. .github/workflows/release.yml stages it on npm.

const { execSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const changelogPath = join(root, "CHANGELOG.md");
const pkgPath = join(root, "package.json");

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function sh(cmd) {
  return execSync(cmd, { encoding: "utf8" }).trim();
}

function run(cmd) {
  console.log(`\n> ${cmd}`);
  execSync(cmd, { stdio: "inherit" });
}

function readPkg() {
  return JSON.parse(readFileSync(pkgPath, "utf8"));
}

/** owner/repo from package.json repository.url */
function repoSlug() {
  const m = /github\.com[/:]([^/]+\/[^/.]+)/.exec(readPkg().repository.url);
  if (!m) fail("Cannot read the GitHub repository from package.json.");
  return m[1];
}

function assertCleanMainInSync() {
  if (sh("git rev-parse --abbrev-ref HEAD") !== "main") fail("Run this from main.");
  // Untracked files are ignored: they are never committed by this script.
  if (sh("git status --porcelain --untracked-files=no")) {
    fail("Uncommitted changes. Commit or stash first.");
  }
  run("git fetch origin main --tags");
  if (sh("git rev-parse HEAD") !== sh("git rev-parse origin/main")) {
    fail("Local main differs from origin/main. Run `git pull --ff-only` first.");
  }
}

function tagExists(tag) {
  return Boolean(sh(`git tag -l ${tag}`) || sh(`git ls-remote --tags origin refs/tags/${tag}`));
}

function prepare(bump) {
  if (!["patch", "minor", "major"].includes(bump)) {
    fail("Usage: pnpm release:prepare [patch|minor|major]");
  }
  assertCleanMainInSync();

  const changelog = readFileSync(changelogPath, "utf8");
  const unreleased = /^## \[Unreleased\]\n([\s\S]*?)(?=^## \[)/m.exec(changelog);
  if (!unreleased || !unreleased[1].trim()) fail("CHANGELOG.md has no [Unreleased] entries.");

  run(`npm version ${bump} --no-git-tag-version`);
  const { version } = readPkg();
  const tag = `v${version}`;
  const branch = `release/${tag}`;
  if (tagExists(tag)) fail(`Tag ${tag} already exists.`);
  if (sh(`git ls-remote --heads origin ${branch}`)) fail(`Branch ${branch} already exists on origin.`);

  // Local date (sv-SE formats as YYYY-MM-DD): the day you release, not UTC.
  const today = new Date().toLocaleDateString("sv-SE");
  writeFileSync(
    changelogPath,
    changelog.replace("## [Unreleased]\n", `## [Unreleased]\n\n## [${version}] - ${today}\n`),
  );

  run(`git switch -c ${branch}`);
  run("git add package.json CHANGELOG.md");
  run(`git commit -m "chore: release ${tag}"`);
  run(`git push -u origin ${branch}`);
  run("git switch main");

  console.log(`\n✓ ${branch} pushed. Open the PR, merge it when CI is green, then:`);
  console.log(`  https://github.com/${repoSlug()}/compare/main...${branch}?expand=1`);
  console.log("  git pull --ff-only && pnpm release:tag");
}

function tag() {
  assertCleanMainInSync();

  const { version } = readPkg();
  const tag = `v${version}`;
  if (tagExists(tag)) fail(`Tag ${tag} already exists. Did you merge the release PR and pull?`);
  const changelog = readFileSync(changelogPath, "utf8");
  if (!changelog.includes(`\n## [${version}] - `)) {
    fail(`CHANGELOG.md has no [${version}] section. Run pnpm release:prepare first.`);
  }

  run(`git tag -a ${tag} -m "${tag}"`);
  run(`git push origin ${tag}`);

  console.log(`\n✓ ${tag} pushed — the Release workflow stages it on npm.`);
  console.log(`  https://github.com/${repoSlug()}/actions/workflows/release.yml`);
}

const [command, arg] = process.argv.slice(2);
if (command === "prepare") prepare(arg);
else if (command === "tag") tag();
else fail("Usage: node scripts/release.js prepare [patch|minor|major] | tag");
