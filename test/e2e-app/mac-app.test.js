'use strict';

// 真实 Mac 应用的端到端测试：本地中继 ↔ 测试模式下的真实 Mac 应用 ↔ 脚本手机端。
// 由 run-mac.sh 构建测试版应用后调用，需要环境变量 NEXTYPE_E2E_APP_BINARY。
// Mac 应用在测试模式下把收到的内容写进文件而不是粘贴到系统焦点，见 desktop-shared/src/utils/e2e.rs。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createApplication } = require('../../relay-server/server');
const { ScriptedPeer } = require('../../relay-server/test/support/scripted-peer');

const APP_BINARY = process.env.NEXTYPE_E2E_APP_BINARY;
const APP_DATA_DIR = path.join(os.homedir(), 'Library/Application Support/com.nextype.app.e2e');
const RELAY_PORT = 8446;

async function waitUntil(description, probe, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await probe();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`等待超时：${description}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
}

async function readIfExists(file) {
    try {
        return await fs.readFile(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

class MacApp {
    constructor(e2eDir) {
        this.e2eDir = e2eDir;
        this.process = null;
    }

    start() {
        this.process = spawn(APP_BINARY, [], {
            env: {
                ...process.env,
                NEXTYPE_E2E_DIR: this.e2eDir,
                NEXTYPE_E2E_RELAY_URL: `ws://127.0.0.1:${RELAY_PORT}`
            },
            stdio: 'ignore'
        });
    }

    async stop() {
        if (!this.process || this.process.exitCode !== null) return;
        const exited = new Promise((resolve) => this.process.once('exit', resolve));
        this.process.kill('SIGTERM');
        await exited;
    }

    async pairingCode() {
        return waitUntil('Mac 应用生成配对码', async () => {
            const code = await readIfExists(path.join(this.e2eDir, 'pairing-code'));
            return code && /^\d{6}$/.test(code) ? code : null;
        });
    }

    async received() {
        const raw = await readIfExists(path.join(this.e2eDir, 'received.jsonl'));
        return (raw || '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    }

    async setPasteDenied(denied) {
        const marker = path.join(this.e2eDir, 'deny-paste');
        if (denied) await fs.writeFile(marker, '');
        else await fs.rm(marker, { force: true });
    }
}

/** 发送一条内容并返回电脑端针对它的回执（成功或失败）。 */
async function sendAndAwaitReceipt(phone, desktopId, content, action) {
    const messageId = phone.sendSecure(desktopId, { type: 'clipboard', content, action });
    for (;;) {
        const reply = await phone.receiveSecure(10_000);
        if (reply.payload.replyTo === messageId) return reply.payload;
    }
}

test('真实 Mac 应用：配对、收发、失败回执、重启后仍可用', { skip: !APP_BINARY && '未设置 NEXTYPE_E2E_APP_BINARY，请通过 run-mac.sh 运行' }, async () => {
    const e2eDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-e2e-mac-'));
    const relayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-e2e-mac-relay-'));
    // 测试版应用的配置目录由测试创建，每次从空白状态开始
    await fs.rm(APP_DATA_DIR, { recursive: true, force: true });

    // 中继可以在测试中途停机再启动；信任库在同一个文件里，重启后配对关系仍在
    const startRelay = async () => {
        const application = await createApplication({
            allowInsecure: true,
            dataFile: path.join(relayDir, 'trust.json'),
            backupDir: path.join(relayDir, 'backups'),
            logger: { info() {}, warn() {}, error() {} }
        });
        await application.listen(RELAY_PORT, '127.0.0.1');
        return application;
    };
    let relay = await startRelay();

    const mac = new MacApp(e2eDir);
    const phone = ScriptedPeer.phone(RELAY_PORT);
    try {
        mac.start();
        const code = await mac.pairingCode();
        await phone.connect();

        // 配对码先在本机生成，注册到中继是异步的；中继还不认识这个码时稍后重试
        const prepare = await waitUntil('Mac 应用把配对码注册到中继', async () => {
            const result = await phone.submitPairingCode(code);
            return result.type === 'pairing_prepare_client' ? result : null;
        }, 15_000);
        await phone.finishPairing(15_000);
        const macId = prepare.server.deviceId;

        await test('手机发送后，Mac 应用解密出原文并回成功回执', async () => {
            const receipt = await sendAndAwaitReceipt(phone, macId, '来自脚本手机：你好', 'paste-enter');
            assert.equal(receipt.type, 'ack');
            assert.deepEqual(await mac.received(), [
                { content: '来自脚本手机：你好', action: 'paste-enter' }
            ]);
        });

        await test('Mac 端粘贴被拒时，手机立即收到带原因的失败回执', async () => {
            await mac.setPasteDenied(true);
            const receipt = await sendAndAwaitReceipt(phone, macId, '这条会失败', 'paste');
            assert.equal(receipt.type, 'delivery_failed');
            assert.equal(receipt.code, 'ACCESSIBILITY_DENIED');
            assert.equal((await mac.received()).length, 1);
            await mac.setPasteDenied(false);
        });

        await test('手机断线重连后可以继续发送', async () => {
            await phone.disconnect();
            await phone.connect();
            const receipt = await sendAndAwaitReceipt(phone, macId, '手机重连后', 'paste');
            assert.equal(receipt.type, 'ack');
        });

        await test('Mac 应用重启后保留配对，无需重新配对即可收发', async () => {
            await mac.stop();
            await phone.waitFor('server_offline', 10_000);
            mac.start();
            await phone.waitFor('server_online', 30_000);
            const receipt = await sendAndAwaitReceipt(phone, macId, 'Mac 重启后', 'paste-enter');
            assert.equal(receipt.type, 'ack');
            assert.deepEqual((await mac.received()).map((item) => item.content), [
                '来自脚本手机：你好',
                '手机重连后',
                'Mac 重启后'
            ]);
        });

        // 旧逻辑重连 10 次（50 秒）后放弃，中继停机稍久电脑端就永久离线。
        // 停机时间必须超过 50 秒才能证明「不再放弃」。
        await test('中继停机超过一分钟后恢复，Mac 应用自己连回来', async () => {
            await phone.disconnect();
            await relay.close();
            await new Promise((resolve) => setTimeout(resolve, 65_000));
            relay = await startRelay();
            await phone.connect();
            await waitUntil('Mac 应用重新连上中继', async () => {
                phone.send({ type: 'discover' });
                const list = await phone.waitFor('server_list');
                return list.servers.some((server) => server.deviceId === macId);
            }, 30_000);
            const receipt = await sendAndAwaitReceipt(phone, macId, '中继恢复后', 'paste');
            assert.equal(receipt.type, 'ack');
        });
    } finally {
        await mac.stop();
        await phone.disconnect();
        await relay.close();
        await fs.rm(APP_DATA_DIR, { recursive: true, force: true });
        await fs.rm(e2eDir, { recursive: true, force: true });
        await fs.rm(relayDir, { recursive: true, force: true });
    }
});
