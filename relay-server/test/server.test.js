'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const {
    MIN_NODE_MAJOR,
    assertSupportedNodeVersion,
    createApplication,
    loadTlsOptions,
    main,
    resolveStorePaths
} = require('../server');
const { derivePrincipalId } = require('../protocol');
const { atomicWriteJson, CommitUncertainError, TrustStore } = require('../trust-store');

class TestSocket extends EventEmitter {
    constructor() {
        super();
        this.readyState = 1;
        this.bufferedAmount = 0;
        this.messages = [];
    }

    send(raw) {
        this.messages.push(JSON.parse(raw));
    }

    close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit('close');
    }

    terminate() {
        this.close();
    }
}

function p256PublicKey() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return ecdh.getPublicKey().toString('base64');
}

async function receive(protocol, socket, message) {
    await protocol.handleRawMessage(
        protocol.sessions.get(socket),
        JSON.stringify(message)
    );
}

async function register(protocol, socket, token, role, deviceName) {
    await receive(protocol, socket, {
        type: 'register',
        protocolVersion: 2,
        deviceId: derivePrincipalId(token),
        deviceName,
        role,
        authToken: token
    });
}

async function withApplication(callback) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-server-test-'));
    const logger = { info() {}, warn() {}, error() {} };
    const app = await createApplication({
        allowInsecure: true,
        dataFile: path.join(directory, 'trust.json'),
        backupDir: path.join(directory, 'backups'),
        allowedOrigins: new Set(['https://yuanfengai.cn']),
        logger
    });
    await app.listen(0, '127.0.0.1');
    try {
        await callback(app, app.server.address().port);
    } finally {
        await app.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
}

test('健康检查只在服务就绪后返回协议版本', async () => {
    await withApplication(async (_app, port) => {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            status: 'ok',
            protocolVersion: 2,
            nodeVersion: process.versions.node,
            nodeMajor: Number(process.versions.node.split('.')[0])
        });
    });
});

test('Node.js 22 以下启动时 fail-fast，不会创建应用', async () => {
    assert.equal(MIN_NODE_MAJOR, 22);
    assert.throws(
        () => assertSupportedNodeVersion('21.9.0'),
        /Node\.js >=22\.0\.0/
    );

    const exitCodes = [];
    let applicationFactoryCalled = false;
    await main({
        nodeVersion: '18.20.8',
        processRef: { once() {} },
        exit: code => exitCodes.push(code),
        logger: { info() {}, warn() {}, error() {} },
        applicationFactory: async () => {
            applicationFactoryCalled = true;
            throw new Error('不应创建应用');
        }
    });

    assert.equal(applicationFactoryCalled, false);
    assert.deepEqual(exitCodes, [1]);
});

test('浏览器来源不在白名单时，WebSocket 升级被拒绝', async () => {
    await withApplication(async (_app, port) => {
        const statusCode = await new Promise(resolve => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
                origin: 'https://attacker.example'
            });
            ws.once('unexpected-response', (_request, response) => resolve(response.statusCode));
            ws.once('open', () => resolve(101));
            ws.once('error', () => undefined);
        });
        assert.equal(statusCode, 403);
    });
});

test('缺少 TLS 证书时 fail-closed，不会自动启动明文端口', () => {
    assert.throws(() => loadTlsOptions({
        certPath: '/tmp/nextype-does-not-exist.crt',
        keyPath: '/tmp/nextype-does-not-exist.key'
    }), /ENOENT/);
});

test('默认使用独立的 v2 信任库和备份目录', () => {
    const runtimeDirectory = '/tmp/nextype-relay-runtime';
    assert.deepEqual(resolveStorePaths({ runtimeDirectory, environment: {} }), {
        dataFile: path.join(runtimeDirectory, 'trust_relationships_v2.json'),
        backupDir: path.join(runtimeDirectory, 'backups-v2')
    });
});

test('main 的可注入 fatal 回调仍会以非零状态关闭服务', async () => {
    const listeners = new Map();
    const processRef = {
        once(event, callback) {
            listeners.set(event, callback);
        }
    };
    const exitCodes = [];
    let applicationOptions;
    let closeCalls = 0;
    let externalFatal;
    await main({
        processRef,
        exit: code => exitCodes.push(code),
        logger: { info() {}, warn() {}, error() {} },
        onFatal: error => {
            externalFatal = error;
        },
        applicationFactory: async options => {
            applicationOptions = options;
            return {
                async listen() {},
                async close() { closeCalls += 1; }
            };
        }
    });

    const error = new CommitUncertainError('simulated fatal commit');
    applicationOptions.onFatal(error);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(externalFatal, error);
    assert.equal(closeCalls, 1);
    assert.deepEqual(exitCodes, [1]);
    assert.deepEqual([...listeners.keys()], [
        'SIGTERM',
        'SIGINT',
        'uncaughtException',
        'unhandledRejection'
    ]);
});

test('关闭服务时会终止未注册 WebSocket，不会卡在 server.close', async () => {
    await withApplication(async (app, port) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });

        const closePromise = app.close().then(() => 'closed');
        let timeoutId;
        const timeoutPromise = new Promise(resolve => {
            timeoutId = setTimeout(() => resolve('timeout'), 1_000);
        });
        const outcome = await Promise.race([
            closePromise,
            timeoutPromise
        ]);
        clearTimeout(timeoutId);
        if (outcome === 'timeout') {
            ws.terminate();
            await closePromise;
        }
        assert.equal(outcome, 'closed');
    });
});

for (const scenario of [
    { name: '回读匹配', readbackFails: false },
    { name: '回读失败', readbackFails: true }
]) {
    test(`配对 rename 后目录 fsync 持续失败且${scenario.name}时 fail-stop 并由重启收敛`, async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-server-fail-stop-'));
        const dataFile = path.join(root, 'trust.json');
        const backupDir = path.join(root, 'backups');
        let app;
        t.after(async () => {
            await app?.close();
            await fs.rm(root, { recursive: true, force: true });
        });

        let failDirectorySync = false;
        let syncAttempts = 0;
        const store = new TrustStore({
            dataFile,
            backupDir,
            atomicWriter: (target, database) => atomicWriteJson(target, database, {
                directorySyncAttempts: 3,
                directorySyncRetryDelayMs: 0,
                syncDirectoryFn: async () => {
                    if (!failDirectorySync) return;
                    syncAttempts += 1;
                    const error = new Error('persistent directory fsync failure');
                    error.code = 'EIO';
                    throw error;
                },
                readFileFn: async (...args) => {
                    if (failDirectorySync && scenario.readbackFails) {
                        throw new Error('simulated authoritative readback failure');
                    }
                    return fs.readFile(...args);
                }
            })
        });
        let fatalError;
        let resolveFatal;
        const fatalCalled = new Promise(resolve => {
            resolveFatal = resolve;
        });
        const fatalCallback = error => {
            fatalError = error;
            resolveFatal();
        };
        app = await createApplication({
            allowInsecure: true,
            store,
            allowedOrigins: new Set(),
            logger: { info() {}, warn() {}, error() {} },
            onFatal: fatalCallback
        });
        await app.listen(0, '127.0.0.1');

        const phoneToken = 'A'.repeat(43);
        const desktopToken = 'B'.repeat(43);
        const phone = new TestSocket();
        const desktop = new TestSocket();
        app.protocol.handleConnection(phone, { socket: { remoteAddress: '127.0.0.1' } });
        app.protocol.handleConnection(desktop, { socket: { remoteAddress: '127.0.0.2' } });
        await register(app.protocol, phone, phoneToken, 'client', 'Phone');
        await register(app.protocol, desktop, desktopToken, 'server', 'Desktop');

        await receive(app.protocol, desktop, {
            type: 'register_code',
            code: '123456',
            pairingPublicKey: p256PublicKey()
        });
        const pairingSessionId = desktop.messages.at(-1).pairingSessionId;
        const messageId = crypto.randomBytes(18).toString('base64url');
        await receive(app.protocol, phone, {
            type: 'verify_code',
            code: '123456',
            messageId,
            pairingPublicKey: p256PublicKey()
        });

        failDirectorySync = true;
        await receive(app.protocol, phone, {
            type: 'pairing_commit_client',
            messageId,
            pairingSessionId
        });
        await receive(app.protocol, desktop, {
            type: 'pairing_commit_server',
            messageId,
            pairingSessionId
        });
        await fatalCalled;

        assert.equal(syncAttempts, 3);
        assert.equal(fatalError instanceof CommitUncertainError, true);
        assert.equal(app.getFatalError(), fatalError);
        assert.equal(app.isReady(), false);
        for (const socket of [phone, desktop]) {
            assert.equal(
                socket.messages.some(message => message.type === 'pairing_committed'),
                false
            );
            assert.equal(
                socket.messages.some(message => message.type === 'pairing_aborted'),
                false
            );
            assert.equal(
                socket.messages.some(message => message.type === 'error'),
                false
            );
            assert.equal(socket.readyState, 3);
        }

        const port = app.server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {
            status: 'fatal',
            protocolVersion: 2,
            nodeVersion: process.versions.node,
            nodeMajor: Number(process.versions.node.split('.')[0])
        });

        await app.close();
        const restarted = new TrustStore({ dataFile, backupDir });
        await restarted.init();
        assert.equal(
            restarted.isPaired(derivePrincipalId(phoneToken), derivePrincipalId(desktopToken)),
            true
        );
        await restarted.close();
    });
}
