#!/usr/bin/env node
/**
 * `npm run test:py` on every platform: runs the python client tests (client/tests, unittest discover)
 * with the first python ≥ 3.8 that really works — python3, python, then `py -3` — each probed first, so
 * the Microsoft Store stub (`python3` on a fresh Windows, exit 9009) is skipped. VIBEGRAPH_TEST_PYTHON
 * overrides the choice. Extra arguments go to unittest (e.g. `-k ping`). No bytecode is written.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)';

/** Candidate interpreters, in order (argv arrays). */
export function candidates(env = process.env, platform = process.platform) {
  if (env.VIBEGRAPH_TEST_PYTHON) return [[env.VIBEGRAPH_TEST_PYTHON]];
  const list = [['python3'], ['python']];
  if (platform === 'win32') list.push(['py', '-3']);
  return list;
}

export function findPython(env = process.env, platform = process.platform, run = spawnSync) {
  for (const argv of candidates(env, platform)) {
    const r = run(argv[0], [...argv.slice(1), '-c', PROBE], { stdio: 'ignore', timeout: 20000, shell: false });
    if (r.status === 0) return argv;
  }
  return null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const py = findPython();
  if (!py) {
    console.error('test:py: no working python ≥ 3.8 found (tried python3, python' + (process.platform === 'win32' ? ', py -3' : '') + '); set VIBEGRAPH_TEST_PYTHON');
    process.exit(1);
  }
  const r = spawnSync(py[0], [...py.slice(1), '-m', 'unittest', 'discover', '-s', 'client/tests', '-p', 'test_*.py', ...process.argv.slice(2)], {
    cwd: REPO,
    stdio: 'inherit',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  process.exit(r.status ?? 1);
}
