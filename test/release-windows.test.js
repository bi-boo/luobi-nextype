'use strict';

// scripts/release-windows.sh 的测试：用假的 gh 和 git 模拟 GitHub，
// 验证补传流程，以及各种核对不通过时不会上传任何东西。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'release-windows.sh');
const TAG = 'v9.8.7';
const ASSET = 'Nextype_9.8.7_Windows_setup.exe';
const TAG_COMMIT = 'a'.repeat(40);
const INSTALLER_BYTES = 'fake windows installer';
const INSTALLER_HASH = crypto.createHash('sha256').update(INSTALLER_BYTES).digest('hex');

async function fixture(t) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-release-windows-test-'));
    const bin = path.join(root, 'bin');
    const uploads = path.join(root, 'uploads');
    await fsp.mkdir(bin);
    await fsp.mkdir(uploads);

    await fsp.writeFile(path.join(bin, 'git'), `#!/bin/sh
if [ "$1" = "ls-remote" ]; then
  printf '%s\\trefs/tags/${TAG}\\n' "${TAG_COMMIT}"
fi
`, { mode: 0o755 });

    await fsp.writeFile(path.join(bin, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
case "$1 $2" in
  "release view")
    if [ "\${GH_NO_RELEASE:-0}" = "1" ]; then exit 1; fi
    printf '%s\\t%s\\n' "\${GH_IS_DRAFT:-false}" "\${GH_ASSETS:-Nextype_9.8.7_macOS.dmg,Nextype_9.8.7_Android.apk,SHA256SUMS}"
    ;;
  "workflow run")
    if [ "\${GH_OLD_CLI:-0}" != "1" ]; then
      printf '%s\\n' 'https://github.com/example/nextype/actions/runs/4242'
    fi
    ;;
  "run list")
    printf '%s\\n' '4343'
    ;;
  "run view")
    # 模拟 GitHub 刚触发的运行要过一会儿才能查询到
    count=$(cat "$GH_VIEW_COUNT" 2>/dev/null || printf 0)
    count=$((count + 1))
    printf '%s' "$count" > "$GH_VIEW_COUNT"
    if [ "$count" -le "\${GH_RUN_INVISIBLE_TIMES:-0}" ]; then exit 1; fi
    ;;
  "run watch")
    exit "\${GH_BUILD_STATUS:-0}"
    ;;
  "run download")
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--dir" ]; then shift; dir="$1"; fi
      shift
    done
    mkdir -p "$dir"
    printf '%s' '${INSTALLER_BYTES}' > "$dir/Nextype-Windows-setup.exe"
    printf '%s\\n' "\${GH_BUILT_COMMIT:-${TAG_COMMIT}}" > "$dir/SOURCE_COMMIT.txt"
    printf '%s\\n' "\${GH_RECORDED_HASH:-${INSTALLER_HASH}}" > "$dir/SHA256.txt"
    ;;
  "release download")
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--dir" ]; then shift; dir="$1"; fi
      shift
    done
    printf '%s\\n' "\${GH_EXISTING_SUMS:-1111  Nextype_9.8.7_macOS.dmg}" > "$dir/SHA256SUMS"
    ;;
  "release upload")
    cp "$4" "$GH_UPLOADS/"
    ;;
esac
exit 0
`, { mode: 0o755 });

    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    return { bin, uploads, log: path.join(root, 'gh.log') };
}

function run(current, env = {}, args = [TAG]) {
    return spawnSync('bash', [SCRIPT, ...args], {
        cwd: PROJECT_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${current.bin}:${process.env.PATH}`,
            NEXTYPE_REPO: 'example/nextype',
            NEXTYPE_RUN_LOOKUP_INTERVAL: '0',
            GH_LOG: current.log,
            GH_UPLOADS: current.uploads,
            GH_VIEW_COUNT: path.join(current.uploads, '..', 'view-count'),
            ...env
        }
    });
}

async function uploaded(current) {
    return (await fsp.readdir(current.uploads)).sort();
}

test('构建、核对、上传安装包，并把哈希追加进 SHA256SUMS', async (t) => {
    const current = await fixture(t);
    const result = run(current);

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(await uploaded(current), [ASSET, 'SHA256SUMS']);
    assert.equal(await fsp.readFile(path.join(current.uploads, ASSET), 'utf8'), INSTALLER_BYTES);
    assert.equal(
        await fsp.readFile(path.join(current.uploads, 'SHA256SUMS'), 'utf8'),
        `1111  Nextype_9.8.7_macOS.dmg\n${INSTALLER_HASH}  ${ASSET}\n`
    );
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    assert.ok(commands.includes(`workflow run windows-installer.yml --repo example/nextype -f ref=${TAG}`));
    assert.ok(commands.some((line) => line.startsWith('run watch 4242 ')));
});

test('旧版 gh 不返回运行编号时，从运行列表里取', async (t) => {
    const current = await fixture(t);
    const result = run(current, { GH_OLD_CLI: '1' });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    assert.ok(commands.some((line) => line.startsWith('run watch 4343 ')));
});

test('刚触发的运行暂时查询不到时先等它出现，不当成构建失败', async (t) => {
    const current = await fixture(t);
    const result = run(current, { GH_RUN_INVISIBLE_TIMES: '3' });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(await uploaded(current), [ASSET, 'SHA256SUMS']);
});

test('运行一直查询不到：不等待、不上传', async (t) => {
    const current = await fixture(t);
    const result = run(current, { GH_RUN_INVISIBLE_TIMES: '999' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /查询不到运行编号/);
    assert.deepEqual(await uploaded(current), []);
});

test('接管已有的构建时不重复触发', async (t) => {
    const current = await fixture(t);
    const result = run(current, { NEXTYPE_WINDOWS_RUN_ID: '5151' });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    assert.equal(commands.some((line) => line.startsWith('workflow run')), false);
    assert.ok(commands.some((line) => line.startsWith('run watch 5151 ')));
    assert.deepEqual(await uploaded(current), [ASSET, 'SHA256SUMS']);
});

test('安装包不是从该 tag 的提交构建的：拒绝上传', async (t) => {
    const current = await fixture(t);
    const result = run(current, { GH_BUILT_COMMIT: 'b'.repeat(40) });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /不一致，拒绝上传/);
    assert.deepEqual(await uploaded(current), []);
});

test('下载到的安装包哈希与构建机记录不一致：拒绝上传', async (t) => {
    const current = await fixture(t);
    const result = run(current, { GH_RECORDED_HASH: '0'.repeat(64) });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /哈希与构建机记录的不一致/);
    assert.deepEqual(await uploaded(current), []);
});

test('Release 已经有同名安装包：不触发构建，不覆盖', async (t) => {
    const current = await fixture(t);
    const result = run(current, { GH_ASSETS: `SHA256SUMS,${ASSET}` });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /拒绝覆盖/);
    const commands = (await fsp.readFile(current.log, 'utf8')).trim().split('\n');
    assert.equal(commands.some((line) => line.startsWith('workflow run')), false);
});

test('Release 还是 Draft、不存在，或构建失败：都不上传', async (t) => {
    for (const [env, message] of [
        [{ GH_IS_DRAFT: 'true' }, /还是 Draft/],
        [{ GH_NO_RELEASE: '1' }, /找不到 Release/],
        [{ GH_BUILD_STATUS: '1' }, /Windows 构建失败/]
    ]) {
        const current = await fixture(t);
        const result = run(current, env);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, message);
        assert.deepEqual(await uploaded(current), []);
    }
});

test('tag 格式不对时只打印用法', async (t) => {
    const current = await fixture(t);
    const result = run(current, {}, ['2.0.1']);

    assert.equal(result.status, 2);
    assert.match(result.stderr, /用法/);
    await assert.rejects(fsp.access(current.log));
});
