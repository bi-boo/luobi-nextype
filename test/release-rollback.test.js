'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ROLLBACK_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'rollback-release.sh');

async function fixture(t) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-rollback-test-'));
    const bin = path.join(root, 'bin');
    const manifest = path.join(root, 'ROLLBACK.json');
    const log = path.join(root, 'gh.log');
    await fsp.mkdir(bin);
    await fsp.writeFile(manifest, `${JSON.stringify({
        schemaVersion: 1,
        repository: 'example/nextype',
        releaseTag: 'v2.0.0',
        releaseVersion: '2.0.0',
        releaseCommit: 'd'.repeat(40),
        previousLatestTag: 'v1.0.2',
        previousLatestCommit: 'e'.repeat(40),
        generatedAt: '2026-07-13T00:00:00.000Z'
    }, null, 2)}\n`);
    await fsp.writeFile(path.join(bin, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$1 $2 $3" = 'release view v2.0.0' ]; then
  printf '%s\\t%s\\n' "\${GH_FAILED_DRAFT:-false}" "\${GH_FAILED_COMMIT:-${'d'.repeat(40)}}"
fi
if [ "$1" = 'api' ]; then
  case "$*" in
    *git/ref/tags/v2.0.0*) if [ "\${GH_FAILED_DRAFT:-false}" = 'true' ]; then exit 1; fi; printf 'commit\\t%s\\n' "\${GH_FAILED_COMMIT:-${'d'.repeat(40)}}" ;;
    *git/ref/tags/v1.0.2*) printf 'commit\\t%s\\n' "\${GH_PREVIOUS_COMMIT:-${'e'.repeat(40)}}" ;;
    *) printf '%s\\n' "\${GH_LATEST:-v1.0.2}" ;;
  esac
fi
exit 0
`, { mode: 0o755 });
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    return { bin, log, manifest };
}

function runRollback(current, env = {}) {
    return spawnSync('bash', [ROLLBACK_SCRIPT, current.manifest], {
        cwd: PROJECT_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${current.bin}:${process.env.PATH}`,
            GH_LOG: current.log,
            ...env
        }
    });
}

test('GitHub latest 回滚要求与清单完全一致的显式确认', async (t) => {
    const current = await fixture(t);
    const result = runRollback(current);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /NEXTYPE_ROLLBACK_CONFIRM='v2\.0\.0->v1\.0\.2'/);
    await assert.rejects(fsp.access(current.log));
});

test('GitHub latest 回滚先收回失败版本，再恢复并验证上一版', async (t) => {
    const current = await fixture(t);
    const result = runRollback(current, {
        NEXTYPE_ROLLBACK_CONFIRM: 'v2.0.0->v1.0.2'
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    const withdraw = commands.findIndex(line => line.startsWith('release edit v2.0.0 '));
    const restore = commands.findIndex(line => line.startsWith('release edit v1.0.2 '));
    assert.ok(withdraw >= 0 && restore > withdraw, commands.join('\n'));
    assert.match(commands[withdraw], /--draft=true/);
    assert.match(commands[withdraw], /--latest=false/);
    assert.match(commands[restore], /--latest/);
    assert.equal(commands.at(-1), 'api repos/example/nextype/releases/latest --jq .tag_name');
});

test('GitHub latest 回滚对公网 latest 复核失败时返回失败', async (t) => {
    const current = await fixture(t);
    const result = runRollback(current, {
        NEXTYPE_ROLLBACK_CONFIRM: 'v2.0.0->v1.0.2',
        GH_LATEST: 'v2.0.0'
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /回滚验证失败/);
});

test('GitHub latest 回滚拒绝已被移动的上一版 tag', async (t) => {
    const current = await fixture(t);
    const result = runRollback(current, {
        NEXTYPE_ROLLBACK_CONFIRM: 'v2.0.0->v1.0.2',
        GH_PREVIOUS_COMMIT: 'c'.repeat(40)
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /远端 v1\.0\.2 的目标提交与回滚清单不一致/);
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.startsWith('release edit ')), false);
});

test('失败版本仍是 Draft、尚无 tag 时，按 Draft 的目标提交核对并完成回滚', async (t) => {
    const current = await fixture(t);
    const result = runRollback(current, {
        NEXTYPE_ROLLBACK_CONFIRM: 'v2.0.0->v1.0.2',
        GH_FAILED_DRAFT: 'true'
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    assert.equal(commands.some(line => line.includes('git/ref/tags/v2.0.0')), false);
    assert.equal(commands.some(line => line.startsWith('release edit v1.0.2 ')), true);
});

test('Draft 的目标提交与清单不一致时拒绝回滚', async (t) => {
    const current = await fixture(t);
    const result = runRollback(current, {
        NEXTYPE_ROLLBACK_CONFIRM: 'v2.0.0->v1.0.2',
        GH_FAILED_DRAFT: 'true',
        GH_FAILED_COMMIT: 'c'.repeat(40)
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /远端 v2\.0\.0 的目标提交与回滚清单不一致/);
});
