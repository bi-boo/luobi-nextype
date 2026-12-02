'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SOURCE_GUARD = path.join(PROJECT_ROOT, 'scripts', 'release-source-guard.sh');

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { encoding: 'utf8', ...options });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result;
}

async function createGitFixture(t) {
    const fixture = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-source-guard-'));
    const origin = path.join(fixture, 'origin.git');
    const repository = path.join(fixture, 'repository');
    const scripts = path.join(repository, 'scripts');
    await fsp.mkdir(scripts, { recursive: true });
    await fsp.copyFile(SOURCE_GUARD, path.join(scripts, 'release-source-guard.sh'));
    await fsp.chmod(path.join(scripts, 'release-source-guard.sh'), 0o755);
    await fsp.writeFile(
        path.join(scripts, 'version-contract.js'),
        "if (process.env.FAIL_VERSION_CONTRACT === 'true') process.exit(31); console.log('fixture version contract OK');\n"
    );
    await fsp.writeFile(path.join(repository, 'README.md'), 'fixture\n');

    run('git', ['init', '--bare', origin]);
    run('git', ['init', '-b', 'main'], { cwd: repository });
    run('git', ['config', 'user.name', 'Nextype Test'], { cwd: repository });
    run('git', ['config', 'user.email', 'nextype-test@example.invalid'], { cwd: repository });
    run('git', ['add', '.'], { cwd: repository });
    run('git', ['commit', '-m', 'fixture'], { cwd: repository });
    run('git', ['remote', 'add', 'origin', origin], { cwd: repository });
    run('git', ['push', '-u', 'origin', 'main'], { cwd: repository });

    t.after(() => fsp.rm(fixture, { recursive: true, force: true }));
    const head = run('git', ['rev-parse', 'HEAD'], { cwd: repository }).stdout.trim();
    return { fixture, origin, repository, head };
}

function runGuard(repository, env = {}) {
    return spawnSync('bash', [path.join(repository, 'scripts', 'release-source-guard.sh')], {
        cwd: repository,
        encoding: 'utf8',
        env: { ...process.env, ...env }
    });
}

async function writeExecutable(filePath, contents) {
    await fsp.writeFile(filePath, contents, { mode: 0o755 });
}

test('生产部署源码门禁只允许已同步的 main 干净提交', async (t) => {
    const fixture = await createGitFixture(t);
    const success = runGuard(fixture.repository, { NEXTYPE_DEPLOY_COMMIT: fixture.head });
    assert.equal(success.status, 0, success.stderr || success.stdout);
    assert.match(success.stdout, /版本合约/);
    assert.match(success.stdout, new RegExp(fixture.head));

    await fsp.appendFile(path.join(fixture.repository, 'README.md'), 'dirty\n');
    const dirty = runGuard(fixture.repository, { NEXTYPE_DEPLOY_COMMIT: fixture.head });
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /工作区存在未提交改动/);
});

test('源码门禁 fetch 后拒绝落后于 origin\/main 的 HEAD', async (t) => {
    const fixture = await createGitFixture(t);
    const updater = path.join(fixture.fixture, 'updater');
    run('git', ['clone', '--branch', 'main', fixture.origin, updater]);
    run('git', ['config', 'user.name', 'Nextype Test'], { cwd: updater });
    run('git', ['config', 'user.email', 'nextype-test@example.invalid'], { cwd: updater });
    await fsp.appendFile(path.join(updater, 'README.md'), 'upstream\n');
    run('git', ['add', 'README.md'], { cwd: updater });
    run('git', ['commit', '-m', 'upstream'], { cwd: updater });
    run('git', ['push', 'origin', 'main'], { cwd: updater });

    const result = runGuard(fixture.repository, { NEXTYPE_DEPLOY_COMMIT: fixture.head });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /HEAD .* 与 origin\/main .* 不一致/);
});

test('源码门禁要求显式完整 HEAD，并且版本合约不可跳过', async (t) => {
    const fixture = await createGitFixture(t);
    const missing = runGuard(fixture.repository);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /NEXTYPE_DEPLOY_COMMIT/);

    const abbreviated = runGuard(fixture.repository, {
        NEXTYPE_DEPLOY_COMMIT: fixture.head.slice(0, 12)
    });
    assert.notEqual(abbreviated.status, 0);
    assert.match(abbreviated.stderr, /与 HEAD .* 不一致/);

    const failedContract = runGuard(fixture.repository, {
        NEXTYPE_DEPLOY_COMMIT: fixture.head,
        FAIL_VERSION_CONTRACT: 'true'
    });
    assert.equal(failedContract.status, 31);
});

test('紧急绕过要求精确 true 和可审计原因，并输出醒目警告', async (t) => {
    const fixture = await createGitFixture(t);
    await fsp.appendFile(path.join(fixture.repository, 'README.md'), 'dirty\n');

    const shortReason = runGuard(fixture.repository, {
        NEXTYPE_EMERGENCY_DEPLOY: 'true',
        NEXTYPE_EMERGENCY_DEPLOY_REASON: 'too short'
    });
    assert.notEqual(shortReason.status, 0);
    assert.match(shortReason.stderr, /不少于 20 个字符/);

    const emergency = runGuard(fixture.repository, {
        NEXTYPE_EMERGENCY_DEPLOY: 'true',
        NEXTYPE_EMERGENCY_DEPLOY_REASON: 'production incident approved by owner'
    });
    assert.equal(emergency.status, 0, emergency.stderr || emergency.stdout);
    assert.match(emergency.stderr, /紧急绕过生产部署源码门禁/);
    assert.match(emergency.stderr, /production incident approved by owner/);
});

test('两个部署脚本均在首次远程调用前执行共享门禁', () => {
    for (const relativePath of ['relay-server/deploy.sh', 'website/deploy.sh']) {
        const script = fs.readFileSync(path.join(PROJECT_ROOT, relativePath), 'utf8');
        const guardIndex = script.indexOf('"$PROJECT_ROOT/scripts/release-source-guard.sh"');
        const remoteIndexes = [script.indexOf('\nssh '), script.indexOf('\nscp ')]
            .filter(index => index >= 0);
        assert.notEqual(guardIndex, -1, relativePath);
        assert.ok(remoteIndexes.length > 0, relativePath);
        assert.ok(guardIndex < Math.min(...remoteIndexes), relativePath);
    }
});

test('官网部署用防缓存公网响应校验版本、构建号和占位文案', () => {
    const script = fs.readFileSync(path.join(PROJECT_ROOT, 'website', 'deploy.sh'), 'utf8');
    assert.match(script, /EXPECTED_VERSION/);
    assert.match(script, /EXPECTED_MIN_VERSION/);
    assert.match(script, /EXPECTED_BUILD_NUMBER/);
    assert.match(script, /version\.json\?deploy=\$release_id/);
    assert.match(script, /Cache-Control: no-cache/);
    assert.match(script, /payload\.version === expectedVersion/);
    assert.match(script, /payload\.minVersion === expectedMinVersion/);
    assert.match(script, /payload\.buildNumber/);
    assert.match(script, /敬请期待\|coming/);
    assert.match(script, /restore|rollback/);
});

test('官网公网版本校验失败时恢复原站点目录', async (t) => {
    const fixture = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-website-deploy-'));
    const binDir = path.join(fixture, 'bin');
    const webRoot = path.join(fixture, 'website');
    const releasesDir = path.join(fixture, 'releases');
    const stagingRoot = path.join(fixture, 'staging');
    await fsp.mkdir(binDir, { recursive: true });
    await fsp.mkdir(webRoot, { recursive: true });
    await fsp.writeFile(path.join(webRoot, 'index.html'), 'previous website\n');
    t.after(() => fsp.rm(fixture, { recursive: true, force: true }));

    await writeExecutable(path.join(binDir, 'ssh'), `#!/bin/bash
set -e
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|-i) shift 2 ;;
    *) break ;;
  esac
done
shift
exec "$@"
`);
    await writeExecutable(path.join(binDir, 'scp'), `#!/bin/bash
set -e
items=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -r) shift ;;
    -o|-i) shift 2 ;;
    *) items+=("$1"); shift ;;
  esac
done
count="${'$'}{#items[@]}"
destination="${'$'}{items[$((count - 1))]}"
destination="${'$'}{destination#*:}"
mkdir -p "$destination"
for ((index = 0; index < count - 1; index++)); do
  cp -R "${'$'}{items[$index]}" "$destination/"
done
`);
    await writeExecutable(path.join(binDir, 'sudo'), `#!/bin/sh
if [ "$1" = "-n" ]; then shift; fi
exec "$@"
`);
    await writeExecutable(path.join(binDir, 'chown'), '#!/bin/sh\nexit 0\n');
    await writeExecutable(path.join(binDir, 'mv'), `#!/bin/sh
if [ "$1" = "-Tf" ]; then
  shift
  exec /bin/mv -f "$@"
fi
exec /bin/mv "$@"
`);
    await writeExecutable(path.join(binDir, 'curl'), `#!/bin/sh
output=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) shift; output="$1" ;;
    http://*|https://*) url="$1" ;;
  esac
  shift
done
case "$url" in
  */version.json*) content="$FAKE_PUBLIC_VERSION_JSON" ;;
  *) content="$FAKE_PUBLIC_PAGE" ;;
esac
if [ -n "$output" ]; then
  printf '%s' "$content" > "$output"
else
  printf '%s' "$content"
fi
`);
    await writeExecutable(path.join(binDir, 'node'), `#!/bin/sh
if [ "$1" = "$PROJECT_ROOT/scripts/sync-app-store-link.js" ] && [ "$2" = 'require-configured' ]; then
  exit 0
fi
exec "$REAL_NODE" "$@"
`);

    const result = spawnSync('bash', [path.join(PROJECT_ROOT, 'website', 'deploy.sh')], {
        cwd: PROJECT_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            PROJECT_ROOT,
            REAL_NODE: process.execPath,
            NEXTYPE_SSH_TARGET: 'local-fixture',
            NEXTYPE_WEBSITE_ROOT: webRoot,
            NEXTYPE_WEBSITE_RELEASES_DIR: releasesDir,
            NEXTYPE_WEBSITE_STAGING_ROOT: stagingRoot,
            NEXTYPE_WEBSITE_HEALTH_URL: 'https://website.example.invalid/',
            NEXTYPE_EMERGENCY_DEPLOY: 'true',
            NEXTYPE_EMERGENCY_DEPLOY_REASON: 'test fixture verifies automatic website rollback',
            FAKE_PUBLIC_VERSION_JSON: JSON.stringify({
                version: '1.9.9',
                minVersion: '1.9.9',
                buildNumber: 10909
            }),
            FAKE_PUBLIC_PAGE: '<html><body>ready</body></html>'
        }
    });

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /官网已回滚到上一版本/);
    assert.equal(fs.lstatSync(webRoot).isDirectory(), true);
    assert.equal(await fsp.readFile(path.join(webRoot, 'index.html'), 'utf8'), 'previous website\n');
});
