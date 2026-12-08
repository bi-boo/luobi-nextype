'use strict';

// 真实 App 端到端测试用的本地环境：
// 在 127.0.0.1 上启动一台明文中继，再用脚本客户端扮演一台「电脑」。
// 模拟器里的真实手机 App 连到这台中继，与脚本电脑配对、收发。
// 测试脚本通过控制端口切换电脑的行为、让中继停机再恢复，并读取电脑实际收到的内容。
//
// 用法：node test/e2e-app/stub-desktop.js [中继端口=8444] [控制端口=8445]

const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createApplication } = require('../../relay-server/server');
const { ScriptedPeer } = require('../../relay-server/test/support/scripted-peer');

const RELAY_PORT = Number(process.argv[2] || 8444);
const CONTROL_PORT = Number(process.argv[3] || 8445);
const FOREVER_MS = 24 * 60 * 60 * 1000;

const state = {
    mode: 'ack',
    received: [],
    paired: []
};

async function main() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-e2e-app-'));
    // 中继可以中途停机再启动；信任库在同一个文件里，重启后配对关系仍在
    const startRelay = async () => {
        const application = await createApplication({
            allowInsecure: true,
            dataFile: path.join(directory, 'trust.json'),
            backupDir: path.join(directory, 'backups'),
            logger: { info() {}, warn() {}, error: console.error }
        });
        await application.listen(RELAY_PORT, '127.0.0.1');
        return application;
    };
    let relay = await startRelay();

    const desktop = ScriptedPeer.desktop(RELAY_PORT, { deviceName: 'E2E 测试电脑' });
    let generation = 0;

    // 每次上线后持续处理配对请求和业务消息；下线时旧循环随连接关闭而结束。
    async function serve() {
        const current = ++generation;
        await desktop.connect();
        void (async () => {
            while (current === generation) {
                const message = await desktop.receiveSecure(FOREVER_MS);
                if (message.payload.type !== 'clipboard') continue;
                state.received.push({
                    content: message.payload.content,
                    action: message.payload.action
                });
                const reply = state.mode === 'fail'
                    ? { type: 'delivery_failed', replyTo: message.messageId, code: 'ACCESSIBILITY_DENIED' }
                    : { type: 'ack', replyTo: message.messageId };
                desktop.sendSecure(message.from, reply);
            }
        })().catch(() => undefined);
    }

    async function offerCode(code) {
        await desktop.offerPairingCode(code);
        void (async () => {
            // 配对码 60 秒过期，等待时间与之对齐
            await desktop.acceptPairing(60_000);
            await desktop.finishPairing(30_000);
            state.paired = [...desktop.sharedKeys.keys()];
        })().catch((error) => console.error('配对未完成:', error.message));
    }

    await serve();

    const control = http.createServer(async (request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        const reply = (status, body) => {
            response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify(body));
        };
        try {
            if (request.method === 'GET' && url.pathname === '/state') {
                return reply(200, state);
            }
            if (request.method !== 'POST') return reply(405, { error: 'method not allowed' });
            switch (url.pathname) {
                case '/offer':
                    await offerCode(url.searchParams.get('code'));
                    return reply(200, { ok: true });
                case '/mode':
                    state.mode = url.searchParams.get('value') === 'fail' ? 'fail' : 'ack';
                    return reply(200, { mode: state.mode });
                case '/offline':
                    generation += 1;
                    await desktop.disconnect();
                    return reply(200, { ok: true });
                case '/online':
                    await serve();
                    return reply(200, { ok: true });
                case '/relay-down':
                    generation += 1;
                    await desktop.disconnect();
                    if (relay) await relay.close();
                    relay = null;
                    return reply(200, { ok: true });
                case '/relay-up':
                    if (!relay) relay = await startRelay();
                    await serve();
                    return reply(200, { ok: true });
                case '/clear-received':
                    state.received = [];
                    return reply(200, { ok: true });
                default:
                    return reply(404, { error: 'not found' });
            }
        } catch (error) {
            return reply(500, { error: error.message });
        }
    });
    await new Promise((resolve) => control.listen(CONTROL_PORT, '127.0.0.1', resolve));
    console.log(`ready relay=ws://127.0.0.1:${RELAY_PORT} control=http://127.0.0.1:${CONTROL_PORT}`);

    const shutdown = async () => {
        control.close();
        generation += 1;
        await desktop.disconnect();
        if (relay) await relay.close();
        await fs.rm(directory, { recursive: true, force: true });
        process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
