"use strict";
// Release helper — run with: pnpm release [patch|minor|major]
// Steps:
//   1. Checks: on main, clean tree, in sync with origin, [Unreleased] not empty
//   2. Bumps package.json and moves [Unreleased] to a dated version section
//   3. Commits, tags vX.Y.Z and pushes both
// Publishing is done by .github/workflows/release.yml when the tag arrives.

const { execSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const bump = process.argv[2];
if (!["patch", "minor", "major"].includes(bump)) {
  fail("Usage: pnpm release [patch|minor|major]");
}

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

// --- checks -----------------------------------------------------------------

if (sh("git rev-parse --abbrev-ref HEAD") !== "main") fail("Release from main only.");
// Untracked files are ignored: only package.json and CHANGELOG.md are committed.
if (sh("git status --porcelain --untracked-files=no")) fail("Uncommitted changes. Commit or stash first.");
run("git fetch origin main --tags");
if (sh("git rev-parse HEAD") !== sh("git rev-parse origin/main")) {
  fail("Local main differs from origin/main. Pull or push first.");
}

const changelogPath = join(__dirname, "..", "CHANGELOG.md");
const changelog = readFileSync(changelogPath, "utf8");
const unreleased = /^## \[Unreleased\]\n([\s\S]*?)(?=^## \[)/m.exec(changelog);
if (!unreleased || !unreleased[1].trim()) fail("CHANGELOG.md has no [Unreleased] entries.");

// --- bump + changelog -------------------------------------------------------

run(`npm version ${bump} --no-git-tag-version`);
const { version } = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
const tag = `v${version}`;
if (sh(`git tag -l ${tag}`)) fail(`Tag ${tag} already exists.`);

const today = new Date().toISOString().slice(0, 10);
writeFileSync(
  changelogPath,
  changelog.replace("## [Unreleased]\n", `## [Unreleased]\n\n## [${version}] - ${today}\n`),
);

// --- commit, tag, push ------------------------------------------------------

run("git add package.json CHANGELOG.md");
run(`git commit -m "chore: release ${tag}"`);
run(`git tag -a ${tag} -m "${tag}"`);
run(`git push --atomic origin main ${tag}`);

console.log(`\n✓ ${tag} pushed — the Release workflow publishes it to npm.`);
console.log("  https://github.com/maku85/mongoose-lens/actions/workflows/release.yml");
