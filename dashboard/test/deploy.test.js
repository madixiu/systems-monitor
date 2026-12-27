import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const deployScript = resolve(dirname(fileURLToPath(import.meta.url)), '../../deploy.sh')

test('deployment reuses only validated matching dashboard dependencies', { skip: !existsSync(deployScript) }, () => {
  const root = mkdtempSync(join(tmpdir(), 'pak-deploy-test-'))
  const bin = join(root, 'bin')
  const dashboard = join(root, 'dashboard')
  const log = join(root, 'npm.log')
  const sshLog = join(root, 'ssh.log')
  const rsyncLog = join(root, 'rsync.log')
  const curlLog = join(root, 'curl.log')
  mkdirSync(bin)
  mkdirSync(dashboard)
  copyFileSync(deployScript, join(root, 'deploy.sh'))
  writeFileSync(join(dashboard, 'package.json'), '{}')
  writeFileSync(join(dashboard, 'package-lock.json'), '{}')

  function command(name, body) {
    const path = join(bin, name)
    writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`)
    chmodSync(path, 0o755)
  }
  command('cargo', `
mkdir -p "$MOCK_ROOT/server/target/release"
printf '#!/bin/sh\\n' > "$MOCK_ROOT/server/target/release/pak-monitor-server"
chmod +x "$MOCK_ROOT/server/target/release/pak-monitor-server"`)
  command('curl', `
echo "$*" >> "$MOCK_CURL_LOG"
if [[ "\${MOCK_POST_FAIL:-0}" == 1 ]] && (( $(wc -l < "$MOCK_CURL_LOG") > 2 )); then exit 7; fi
printf 200`)
  command('sleep', ':')
  command('npm', `
case "$1" in
  --version) echo "\${MOCK_NPM_VERSION:-1.0}" ;;
  ci)
    echo ci >> "$MOCK_LOG"
    if [[ "\${MOCK_CI_FAIL:-0}" == 1 ]]; then exit 1; fi
    mkdir -p node_modules ;;
  ls)
    echo ls >> "$MOCK_LOG"
    if [[ "\${MOCK_BROKEN:-0}" == 1 ]]; then exit 1; fi ;;
  run)
    echo build >> "$MOCK_LOG"
    mkdir -p dist
    echo '<html></html>' > dist/index.html ;;
  *) exit 1 ;;
esac`)
  command('ssh', `
printf '%q ' "$@" >> "$MOCK_SSH_LOG"
printf '\\n' >> "$MOCK_SSH_LOG"
case "$*" in
  *mktemp*) echo /home/test/.cache/pak-monitor-deploy.12345678 ;;
  *'Required remote command not found'*)
    if [[ "\${MOCK_REMOTE_MISSING:-0}" == 1 ]]; then
      echo 'Required remote command not found: rsync' >&2
      exit 1
    fi ;;
  *deploy-remote.sh*) if [[ "\${MOCK_REMOTE_FAIL:-0}" == 1 ]]; then exit 42; fi ;;
esac`)
  command('rsync', 'echo "$*" >> "$MOCK_RSYNC_LOG"')

  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MOCK_ROOT: root, MOCK_LOG: log, MOCK_SSH_LOG: sshLog, MOCK_RSYNC_LOG: rsyncLog, MOCK_CURL_LOG: curlLog }
  const deploy = (extra = {}) => execFileSync('bash', [join(root, 'deploy.sh')], {
    env: { ...env, ...extra }, encoding: 'utf8', stdio: 'pipe',
  })
  const logEntries = () => readFileSync(log, 'utf8').trim().split('\n')
  try {
    deploy()
    assert.deepEqual(logEntries(), ['ci', 'build'])
    const sshCalls = readFileSync(sshLog, 'utf8').trim().split('\n')
    const rsyncCalls = readFileSync(rsyncLog, 'utf8').trim().split('\n')
    const controlPath = sshCalls[0].match(/ControlPath=([^ ]+)/)?.[1]
    assert.ok(controlPath)
    assert.ok(sshCalls.every((line) => line.includes(`ControlPath=${controlPath}`)))
    assert.equal(rsyncCalls.length, 3)
    assert.ok(rsyncCalls.every((line) => line.includes(`ControlPath=${controlPath}`)))
    assert.match(readFileSync(curlLog, 'utf8'), /--connect-to systems-monitor\.pak:443:192\.168\.12\.200:443/)
    deploy()
    assert.deepEqual(logEntries().slice(-2), ['ls', 'build'])
    writeFileSync(join(dashboard, 'package-lock.json'), '{"changed":true}')
    deploy()
    assert.deepEqual(logEntries().slice(-2), ['ci', 'build'])
    deploy({ MOCK_NPM_VERSION: '2.0' })
    assert.deepEqual(logEntries().slice(-2), ['ci', 'build'])
    deploy({ MOCK_NPM_VERSION: '2.0', MOCK_BROKEN: '1' })
    assert.deepEqual(logEntries().slice(-3), ['ls', 'ci', 'build'])
    assert.throws(() => deploy({ MOCK_NPM_VERSION: '2.0', MOCK_BROKEN: '1', MOCK_CI_FAIL: '1' }))
    deploy({ MOCK_NPM_VERSION: '2.0' })
    assert.deepEqual(logEntries().slice(-2), ['ci', 'build'])
    const previousSshCalls = readFileSync(sshLog, 'utf8').trim().split('\n').length
    assert.throws(() => deploy({ MOCK_NPM_VERSION: '2.0', MOCK_REMOTE_FAIL: '1' }), (error) => {
      assert.match(error.stderr.toString(), /Remote staging retained for diagnosis and possible recovery/)
      return true
    })
    const failedCalls = readFileSync(sshLog, 'utf8').trim().split('\n').slice(previousSshCalls)
    assert.ok(failedCalls.some((line) => line.includes('deploy-remote.sh')))
    assert.ok(!failedCalls.some((line) => line.includes('rm -rf')))
    assert.ok(failedCalls.some((line) => line.includes('-O exit')))
    const callsBeforeMissing = readFileSync(sshLog, 'utf8').trim().split('\n').length
    assert.throws(() => deploy({ MOCK_NPM_VERSION: '2.0', MOCK_REMOTE_MISSING: '1' }), (error) => {
      assert.match(error.stderr.toString(), /Required remote command not found: rsync/)
      return true
    })
    const missingCalls = readFileSync(sshLog, 'utf8').trim().split('\n').slice(callsBeforeMissing)
    assert.ok(!missingCalls.some((line) => line.includes('mktemp')))
    writeFileSync(curlLog, '')
    const callsBeforeHealthFailure = readFileSync(sshLog, 'utf8').trim().split('\n').length
    assert.throws(() => deploy({ MOCK_NPM_VERSION: '2.0', MOCK_POST_FAIL: '1' }), (error) => {
      assert.match(error.stderr.toString(), /Local HTTPS verification failed; attempting remote rollback/)
      return true
    })
    const healthFailureCalls = readFileSync(sshLog, 'utf8').trim().split('\n').slice(callsBeforeHealthFailure)
    assert.ok(healthFailureCalls.some((line) => line.includes('deploy-remote.sh') && line.includes('rollback')))
    assert.ok(!healthFailureCalls.some((line) => line.includes('rm -rf')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remote deployment reports failed commands and preserves rollback evidence', { skip: !existsSync(deployScript) }, () => {
  const root = mkdtempSync(join(tmpdir(), 'pak-deploy-remote-test-'))
  const stage = join(root, 'stage')
  const bin = join(root, 'bin')
  const dashboard = join(root, 'Desktop', 'dist')
  mkdirSync(stage)
  mkdirSync(bin)
  mkdirSync(dashboard, { recursive: true })
  writeFileSync(join(stage, 'pak-monitor-server'), 'new binary')
  mkdirSync(join(stage, 'frontend'))
  writeFileSync(join(stage, 'frontend', 'index.html'), 'new dashboard')
  writeFileSync(join(root, 'fake-server'), 'previous binary')
  writeFileSync(join(dashboard, 'index.html'), 'previous dashboard')
  const script = readFileSync(deployScript, 'utf8').split("<<'REMOTE_DEPLOY'\n")[1].split('\nREMOTE_DEPLOY')[0]
    .replace('server_binary="/opt/pak-monitor/pak-monitor-server"', 'server_binary="$HOME/fake-server"')
  assert.doesNotMatch(script, /\bcurl\b/)
  const remoteScript = join(stage, 'deploy-remote.sh')
  writeFileSync(remoteScript, script)
  const sudo = join(bin, 'sudo')
  writeFileSync(sudo, `#!/usr/bin/env bash
if [[ "$1" == "install" ]]; then
  if [[ "\${MOCK_INSTALL_FAIL:-0}" == 1 ]]; then exit 1; fi
  shift
  while [[ "$1" == -* ]]; do shift 2; done
  cp -- "$1" "$2"
fi
exit 0
`)
  chmodSync(sudo, 0o755)
  const curl = join(bin, 'curl')
  writeFileSync(curl, '#!/usr/bin/env bash\nprintf 200\n')
  chmodSync(curl, 0o755)
  const rsync = join(bin, 'rsync')
  writeFileSync(rsync, '#!/usr/bin/env bash\ncp -a -- "$3/." "$4/"\n')
  chmodSync(rsync, 0o755)
  try {
    assert.throws(() => execFileSync('bash', [remoteScript, stage, 'apply'], {
      env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, MOCK_INSTALL_FAIL: '1' }, encoding: 'utf8', stdio: 'pipe',
    }), (error) => {
      const stderr = error.stderr.toString()
      assert.match(stderr, /Remote deployment failed at line \d+: sudo install/)
      assert.match(stderr, /Could not restore server binary/)
      assert.match(stderr, /Remote staging retained at/)
      return true
    })
    assert.equal(readFileSync(join(stage, 'pak-monitor-server.previous'), 'utf8'), 'previous binary')
    writeFileSync(join(root, 'fake-server'), 'new binary')
    writeFileSync(join(dashboard, 'index.html'), 'new dashboard')
    execFileSync('bash', [remoteScript, stage, 'rollback'], {
      env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, MOCK_INSTALL_FAIL: '0' },
      encoding: 'utf8', stdio: 'pipe',
    })
    assert.equal(readFileSync(join(root, 'fake-server'), 'utf8'), 'previous binary')
    assert.equal(readFileSync(join(dashboard, 'index.html'), 'utf8'), 'previous dashboard')
    assert.throws(() => execFileSync('bash', [remoteScript, stage, 'rollback'], {
      env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, MOCK_INSTALL_FAIL: '1' },
      encoding: 'utf8', stdio: 'pipe',
    }), /Could not restore server binary/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
