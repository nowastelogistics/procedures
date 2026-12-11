import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/docker.yml', import.meta.url), 'utf8'));
const getStep = name => workflow.jobs.sign.steps.find(step => step.name === name);
const setup = getStep('Prepare WMan Development signing retry');
const sign = getStep('Sign published image');
const attest = getStep('Attach SBOM attestation');
const bash = process.env.BASH_EXE || 'bash';
const image = 'example.invalid/wmanapi@sha256:fixture';
const rekorError = 'Error: Post "https://rekor.sigstore.dev/api/v1/log/entries": giving up after 2 attempt(s): status 500: {"message":"unexpected result from transparency log"}';

function run(t, { command = sign, caseName, ref = 'refs/heads/release/2026.49.1', trySetup = true } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'wman-rekor-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  mkdirSync(join(temp, 'bin'));
  const mock = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$ROOT/calls"
n=$(wc -l < "$ROOT/calls")
case "$CASE_NAME" in
  ok) exit 0 ;;
  retry) if [[ $n -ge 2 ]]; then exit 0; fi ;;
  permanent) echo 'denied: registry permission' >&2; exit 23 ;;
  other-service) echo 'Error: Post "https://registry.example.invalid": status 500: unexpected result from transparency log' >&2; exit 24 ;;
esac
printf '%s\\n' "$REKOR_ERROR" >&2
exit 42
`;
  writeFileSync(join(temp, 'bin', 'cosign'), mock, { mode: 0o755 });
  writeFileSync(join(temp, 'bin', 'sleep'), '#!/usr/bin/env bash\nprintf "%s\\n" "$1" >> "$ROOT/waits"\n', { mode: 0o755 });
  writeFileSync(join(temp, 'github-env'), '');
  writeFileSync(join(temp, 'calls'), '');
  writeFileSync(join(temp, 'waits'), '');
  const root = temp.replaceAll('\\', '/');
  const source = `set -euo pipefail
if command -v cygpath >/dev/null 2>&1; then ROOT=$(cygpath -u "$ROOT"); fi
export PATH="$ROOT/bin:$PATH"
chmod +x "$ROOT/bin/cosign" "$ROOT/bin/sleep"
unset WMAN_DEV_REKOR_RETRY
${trySetup ? `(\n${setup.run}\n)\nset -a\nsource "$GITHUB_ENV"\nset +a\n` : ''}
${command.run}
`;
  const result = spawnSync(bash, ['-s'], {
    env: { ...process.env, ROOT: root, RUNNER_TEMP: root, GITHUB_ENV: root + '/github-env',
      GITHUB_REF: ref, CASE_NAME: caseName, REKOR_ERROR: rekorError, IMAGE_REF: image, SBOM_FILE: 'fixture sbom.json' },
    encoding: 'utf8', input: source, timeout: 10000,
  });
  assert.ifError(result.error);
  return { ...result, commands: readFileSync(join(temp, 'calls'), 'utf8').trim().split('\n').filter(Boolean),
    waits: readFileSync(join(temp, 'waits'), 'utf8').trim().split('\n').filter(Boolean) };
}

test('retries the same digest and args after the exact Rekor failure in signing and attestation', t => {
  for (const [command, args] of [[sign, 'sign --yes ' + image], [attest, 'attest --yes --predicate fixture sbom.json --type spdxjson ' + image]]) {
    const r = run(t, { command, caseName: 'retry' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.commands, [args, args]);
    assert.deepEqual(r.waits, ['15']);
  }
});

test('a normal signature is attempted once with no wait', t => {
  const r = run(t, { caseName: 'ok' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.commands.length, 1);
  assert.deepEqual(r.waits, []);
});

test('repeated Rekor errors stop after three attempts and keep signing failed', t => {
  const r = run(t, { caseName: 'exhaust' });
  assert.equal(r.status, 42, r.stderr);
  assert.equal(r.commands.length, 3);
  assert.deepEqual(r.waits, ['15', '30']);
});

test('permission failures and another service’s HTTP 500 never retry', t => {
  for (const [caseName, status] of [['permanent', 23], ['other-service', 24]]) {
    const r = run(t, { caseName });
    assert.equal(r.status, status, r.stderr);
    assert.equal(r.commands.length, 1);
    assert.deepEqual(r.waits, []);
  }
});

test('repository and branch scope exclude production tags, other callers and noncanonical branches', t => {
  assert.equal(setup.if, "github.repository == 'nowastelogistics/WMan.Api' && startsWith(github.ref, 'refs/heads/release/')");
  for (const opts of [{ ref: 'refs/tags/2026.49.1' }, { ref: 'refs/heads/release/ad-hoc' }, { trySetup: false }]) {
    const r = run(t, { caseName: 'retry', ...opts });
    assert.equal(r.status, 42, r.stderr);
    assert.equal(r.commands.length, 1);
    assert.deepEqual(r.waits, []);
  }
});
