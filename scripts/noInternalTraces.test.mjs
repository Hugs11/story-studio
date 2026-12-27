import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isExemptFromTraceCheck, lineHasInternalTrace, withoutToleratedTraces } from './internalTraces.mjs';

const runFile = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('les fichiers suivis ne contiennent pas de traces internes', async () => {
  const { stdout } = await runFile('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  const files = stdout.split('\0').filter(Boolean);
  const violations = [];
  for (const path of files) {
    if (isExemptFromTraceCheck(path)) continue;
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    if (bytes.includes(0)) continue;
    const content = withoutToleratedTraces(path, bytes.toString('utf8'));
    for (const [index, line] of content.split('\n').entries()) {
      if (lineHasInternalTrace(line)) violations.push(`${path}:${index + 1}`);
    }
  }
  assert.deepEqual(violations, [], `Traces internes :\n${violations.join('\n')}`);
});
