# Contributing to mongoose-lens

## Setup

```sh
git clone https://github.com/maku85/mongoose-lens.git
cd mongoose-lens
pnpm install
```

## Workflow

```sh
pnpm test          # run the full test suite (requires no external services)
pnpm typecheck     # TypeScript type check
pnpm lint          # Biome lint + format check
pnpm lint:fix      # auto-fix lint issues
pnpm build         # compile ESM + CJS output
```

The test suite spins up an in-memory MongoDB instance automatically — no local MongoDB installation needed.

## Making changes

1. Open an issue first for non-trivial changes so we can align on the approach.
2. Create a branch from `main`.
3. Write or update tests for whatever you change.
4. Add an entry under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
5. Open a PR — the CI must be green before merging.

## Commit style

Use conventional commits (`fix:`, `feat:`, `chore:`, `docs:`). Keep the subject line under 72 characters.

## Releasing (maintainers only)

Releases are published to npm by GitHub Actions ([release.yml](.github/workflows/release.yml)) via npm Trusted Publishing: no npm token is stored anywhere, and every version carries provenance.

1. Make sure `## [Unreleased]` in CHANGELOG.md lists the changes, and that CI on `main` is green.
2. From an up-to-date, clean `main`:
   ```sh
   pnpm release patch   # 0.1.0 → 0.1.1
   pnpm release minor   # 0.1.0 → 0.2.0  (breaking changes while < 1.0)
   pnpm release major   # 0.x → 1.0.0
   ```
   The script moves `[Unreleased]` to a dated `[x.y.z]` section, bumps `package.json`, commits, tags `vx.y.z` and pushes both atomically. It does not publish.
3. The tag triggers the Release workflow: it checks the tag matches `package.json`, runs lint, type-check, build, tests and the package smoke test, publishes to npm, then creates the GitHub Release from the CHANGELOG section.

If the workflow fails before publishing, fix the problem on `main`, delete the tag (`git push --delete origin vx.y.z && git tag -d vx.y.z`) and re-tag the fixed commit.

### One-time setup

On npmjs.com → `mongoose-lens` → Settings → Trusted Publisher: GitHub Actions, repository `maku85/mongoose-lens`, workflow `release.yml`. Then, under Publishing access, select "Require two-factor authentication and disallow tokens".
