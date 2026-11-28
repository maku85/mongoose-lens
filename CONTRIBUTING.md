# Contributing to mongoose-lens

## Setup

```sh
git clone https://github.com/maku85/mongoose-lens.git
cd mongoose-lens
pnpm install
```

## Workflow

```sh
pnpm test          # run the full test suite with Vitest (requires no external services)
pnpm typecheck     # TypeScript type check (src + tests)
pnpm lint          # Biome lint + format check
pnpm lint:fix      # auto-fix lint issues
pnpm build         # compile ESM + CJS output
pnpm smoke         # after build: pack the package, load it with require() and import
```

The test suite spins up an in-memory MongoDB instance automatically — no local MongoDB installation needed. The first run downloads the MongoDB binary, so it needs network access once.

## Making changes

1. Open an issue first for non-trivial changes so we can align on the approach.
2. Create a branch from `main`.
3. Write or update tests for whatever you change.
4. Add an entry under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
5. Open a PR — the CI must be green before merging.

## Commit style

Use conventional commits (`fix:`, `feat:`, `chore:`, `docs:`). Keep the subject line under 72 characters.

## Releasing (maintainers only)

Releases are **staged** on npm by GitHub Actions ([release.yml](.github/workflows/release.yml)) via npm Trusted Publishing, then **approved by a maintainer with 2FA**. No npm token is stored anywhere, every version carries provenance, and a compromised CI or repo cannot put a version live on its own.

`main` only changes through pull requests with green CI, the release commit included.

1. Make sure `## [Unreleased]` in CHANGELOG.md lists the changes.
2. From an up-to-date, clean `main`, prepare the release PR:
   ```sh
   pnpm release:prepare patch   # 0.2.0 → 0.2.1
   pnpm release:prepare minor   # 0.2.0 → 0.3.0  (breaking changes while < 1.0)
   pnpm release:prepare major   # 0.x → 1.0.0
   ```
   The script bumps `package.json`, moves `[Unreleased]` to a dated `[x.y.z]` section, commits on `release/vx.y.z`, pushes the branch and prints the link to open the PR. Merge it when CI is green.
3. Tag the merged release:
   ```sh
   git pull --ff-only
   pnpm release:tag
   ```
   It checks `main` is in sync, the tag does not exist and the CHANGELOG has the section, then pushes only the tag `vx.y.z`.
4. The tag triggers the Release workflow: it checks the tag matches `package.json`, runs lint, type-check, build, tests and the package smoke test, runs `npm stage publish`, and creates a **draft** GitHub Release from the CHANGELOG section.
5. Approve the staged version: on npmjs.com (package page → staged versions), or with npm ≥ 11.15:
   ```sh
   npm stage list mongoose-lens
   npm stage approve <stage-id>   # prompts for 2FA
   ```
   A wrong staged version can be discarded with `npm stage reject <stage-id>`.
6. Publish the draft GitHub Release.

If the workflow fails before staging: delete the tag (`git push --delete origin vx.y.z && git tag -d vx.y.z`), fix the problem through a normal PR, then run `pnpm release:tag` again on the merged `main`.

### One-time setup

On npmjs.com → `mongoose-lens` → Settings → Trusted Publisher: GitHub Actions, repository `maku85/mongoose-lens`, workflow `release.yml`, environment empty. Under "Allowed actions" leave **both** "Allow npm publish" and "Allow npm dist-tag" unchecked (stage-only). Then, under Publishing access, select "Require two-factor authentication and disallow tokens".

On GitHub → Settings → Rules → Rulesets:

- **`main`** (target: default branch, bypass list **empty**): restrict deletions, block force pushes, require a pull request before merging (0 required approvals), require status checks to pass — `Test (Node 22, Mongoose 9)`, `Test (Node 24, Mongoose 9)`, `Test (Node 26, Mongoose 9)`, `Test (Node 22, Mongoose 8)` — with "Require branches to be up to date before merging".
- **Release tags** (target: tags matching `v*`, bypass list: repository admins): restrict creations, restrict updates, restrict deletions. Only admins can create or move a release tag.
