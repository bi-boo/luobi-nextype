'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const RELAY_ROOT = path.resolve(__dirname, '..');

test('Node.js 最低运行时在包、锁文件和文档中统一为 22', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(RELAY_ROOT, 'package.json'), 'utf8'));
    const packageLock = JSON.parse(fs.readFileSync(path.join(RELAY_ROOT, 'package-lock.json'), 'utf8'));
    const readme = fs.readFileSync(path.join(RELAY_ROOT, 'README.md'), 'utf8');

    assert.equal(packageJson.engines.node, '>=22.0.0');
    assert.equal(packageLock.packages[''].engines.node, '>=22.0.0');
    assert.match(readme, /Node\.js 22\+/);
    assert.doesNotMatch(readme, /Node\.js 18\+/);
});

test('部署在创建远程 staging 前检查 Node.js 22，检查失败不上传文件', async (t) => {
    const scriptPath = path.join(RELAY_ROOT, 'deploy.sh');
    const script = fs.readFileSync(scriptPath, 'utf8');
    const runtimeCheckIndex = script.indexOf('process.versions.node');
    const stagingIndex = script.indexOf('创建远程 staging');

    assert.notEqual(runtimeCheckIndex, -1);
    assert.notEqual(stagingIndex, -1);
    assert.ok(runtimeCheckIndex < stagingIndex);
    assert.match(script, /currentMajor < minimumMajor/);
    assert.match(script, /MIN_NODE_MAJOR=22/);
    assert.match(script, /payload\.nodeMajor >= minimumNodeMajor/);
    assert.equal(spawnSync('bash', ['-n', scriptPath]).status, 0);

    const fixture = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-relay-deploy-'));
    const binDir = path.join(fixture, 'bin');
    const sshLog = path.join(fixture, 'ssh.log');
    const scpMarker = path.join(fixture, 'scp-called');
    await fsp.mkdir(binDir);
    await fsp.writeFile(path.join(binDir, 'ssh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$SSH_LOG"
cat >/dev/null
exit 42
`, { mode: 0o755 });
    await fsp.writeFile(path.join(binDir, 'scp'), `#!/bin/sh
touch "$SCP_MARKER"
exit 0
`, { mode: 0o755 });
    t.after(() => fsp.rm(fixture, { recursive: true, force: true }));

    const result = spawnSync('bash', [scriptPath], {
        cwd: RELAY_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            NEXTYPE_SERVER_IP: '192.0.2.1',
            NEXTYPE_SSH_KEY: path.join(fixture, 'unused.pem'),
            NEXTYPE_EMERGENCY_DEPLOY: 'true',
            NEXTYPE_EMERGENCY_DEPLOY_REASON: '测试环境只验证远程 Node 预检顺序，不会执行部署',
            SSH_LOG: sshLog,
            SCP_MARKER: scpMarker
        }
    });

    assert.equal(result.status, 42);
    assert.match(fs.readFileSync(sshLog, 'utf8'), /node - 22/);
    assert.equal(fs.existsSync(scpMarker), false);
    assert.doesNotMatch(result.stdout, /📦 创建远程 staging/);
});
