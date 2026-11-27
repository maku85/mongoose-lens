"use strict";
// Packs the library like `npm publish` would, installs the tarball in a temp
// dir and loads it with both require() and import. Run after `pnpm build`.
const { execFileSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, rmSync, symlinkSync, renameSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "..");
// When run from a lifecycle script (prepublishOnly) we inherit the outer npm
// command's config, e.g. npm_config_dry_run, which stops `npm pack` writing.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith("npm_config_")),
);
const dir = mkdtempSync(join(tmpdir(), "mongoose-lens-smoke-"));

try {
  const tgz = execFileSync("npm", ["pack", "--silent", "--pack-destination", dir], {
    cwd: root,
    env,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .pop();
  execFileSync("tar", ["xzf", join(dir, tgz), "-C", dir]);
  mkdirSync(join(dir, "node_modules"));
  renameSync(join(dir, "package"), join(dir, "node_modules", "mongoose-lens"));
  // mongoose is a peer dependency: reuse the dev install.
  symlinkSync(join(root, "node_modules", "mongoose"), join(dir, "node_modules", "mongoose"), "dir");

  const checks = [
    ["CJS", ["-e", "const m=require('mongoose-lens');if(typeof m.mongooseLens!=='function')process.exit(1)"]],
    [
      "ESM",
      [
        "--input-type=module",
        "-e",
        "import {mongooseLens} from 'mongoose-lens';if(typeof mongooseLens!=='function')process.exit(1)",
      ],
    ],
  ];
  for (const [name, args] of checks) {
    execFileSync(process.execPath, args, { cwd: dir, stdio: "inherit" });
    console.log(`smoke: ${name} import OK`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
