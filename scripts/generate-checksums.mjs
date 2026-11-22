/**
 * Generate a coreutils-compatible SHA256SUMS manifest for a release:
 * every file under dist/** plus the npm pack tarball(s) in the project root.
 *
 * Usage: node scripts/generate-checksums.mjs [output-file]
 * Default output: ./SHA256SUMS (relative to the current working directory).
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const outputPath = path.resolve(root, process.argv[2] ?? "SHA256SUMS");
const outputRel = path.relative(root, outputPath);

/** Recursively list every regular file below `relativeDir`. */
function listFiles(relativeDir) {
  const absoluteDir = path.join(root, relativeDir);
  let entries;
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    const relative = path.join(relativeDir, entry.name);
    const absolute = path.join(root, relative);
    if (entry.isDirectory()) {
      found.push(...listFiles(relative));
    } else if (entry.isFile()) {
      found.push(relative);
    } else if (entry.isSymbolicLink() && statSync(absolute).isFile()) {
      found.push(relative);
    }
  }
  return found;
}

const tarballs = readdirSync(root)
  .filter((name) => name.endsWith(".tgz") && statSync(path.join(root, name)).isFile())
  .map((name) => path.relative(root, path.join(root, name)));

const files = [...listFiles("dist"), ...tarballs]
  .filter((file) => file !== outputRel)
  .sort((a, b) => a.localeCompare(b));

if (files.length === 0) {
  console.error("generate-checksums: nothing to checksum — run `npm run build` (and `npm pack`) first.");
  process.exit(1);
}

const lines = files.map((file) => {
  const digest = createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex");
  // Two spaces = binary-safe/coreutils SHA256SUMS format.
  return `${digest}  ${file}`;
});

writeFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
console.info(`generate-checksums: wrote ${lines.length} entries to ${path.relative(root, outputPath)}`);
for (const line of lines) console.info(`  ${line}`);
