import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { REPO_DIR } from './config.mjs';

export function collectProvenance(args = process.argv.slice(2)) {
  const git = (...args) => execFileSync('git', args, { cwd: REPO_DIR, maxBuffer: 64 * 1024 * 1024 });
  const diff = git('diff', '--binary', 'HEAD');
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean).sort();
  const untrackedSha256 = Object.fromEntries(untracked.map(path => [path,
    createHash('sha256').update(readFileSync(join(REPO_DIR, path))).digest('hex')]));
  return { diff, provenance: {
    head: git('rev-parse', 'HEAD').toString().trim(),
    diffSha256: createHash('sha256').update(diff).digest('hex'),
    args,
    untrackedSha256,
    status: git('status', '--porcelain=v1').toString(),
  } };
}

export function codeIdentity({ head, diffSha256, untrackedSha256 }) {
  return JSON.stringify({ head, diffSha256, untrackedSha256 });
}
