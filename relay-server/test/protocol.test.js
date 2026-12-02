'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const crypto = require('node:crypto');

const {
    derivePrincipalId,
    PAIRING_TRANSACTION_TTL_MS,
    RelayProtocol,
    isEncryptedEnvelope,
    parseDeviceIdentity,
    sha256
} = require('../protocol');
const { atomicWriteJson, TrustStore } = require('../trust-store');

class FakeSocket extends EventEmitter {
    constructor() {
        super();
        this.readyState = 1;
        this.bufferedAmount = 0;
        this.messages = [];
        this.closed = null;
        this.failMessageTypes = new Set();
    }

    send(data) {
        const message = JSON.parse(data);
        if (this.failMessageTypes.delete(message.type)) {
            throw new Error(`simulated ${message.type} send failure`);
        }
        this.messages.push(message);
    }

    close(code, reason) {
        this.closed = { code, reason };
        this.readyState = 3;
        this.emit('close');
    }

    lastMessage() {
        return this.messages.at(-1);
    }
}

class FakeStore {
    constructor() {
        this.devices = new Map();
        this.pairings = new Set();
        this.aliases = new Map();
    }

    getDevice(id) {
        const device = this.devices.get(id);
        return device ? { ...device } : null;
    }

    async updateDevice(id, changes) {
        this.devices.set(id, { ...(this.devices.get(id) || {}), id, ...changes });
        return this.getDevice(id);
    }

    pairKey(a, b) {
        return [a, b].sort().join('\u0000');
    }

    isPaired(a, b) {
        return this.pairings.has(this.pairKey(a, b));
    }

    async addPairing(a, b) {
        const created = !this.pairings.has(this.pairKey(a, b));
        this.pairings.add(this.pairKey(a, b));
        return { created };
    }

    async removePairing(a, b) {
        return this.pairings.delete(this.pairKey(a, b));
    }

    getTrustedDevices(id) {
        const result = [];
        for (const key of this.pairings) {
            const [a, b] = key.split('\u0000');
            if (a !== id && b !== id) continue;
            const target = a === id ? b : a;
            const device = this.devices.get(target);
            result.push({
                id: target,
                name: device?.name || 'Unknown Device',
                role: device?.role || 'unknown',
                pairedAt: null
            });
        }
        return result;
    }

    async setAlias(owner, target, alias) {
        this.aliases.set(`${owner}\u0000${target}`, alias);
    }
}

const TOKEN_A = 'A'.repeat(43);
const TOKEN_B = 'B'.repeat(43);
const TOKEN_C = 'C'.repeat(43);
const DEVICE_A = '822b8f6d9b2a5c90775c01f60eb4fc97';
const DEVICE_B = '19b24caf86612e86cc61cad10e0f188d';
const DEVICE_C = '8b46568fe45eb4e389fc1c99b38003d6';

function generateP256PublicKey() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return ecdh.getPublicKey().toString('base64');
}

const PUBLIC_KEY_A = generateP256PublicKey();
const PUBLIC_KEY_B = generateP256PublicKey();
const INVALID_CURVE_PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64');

function encryptedEnvelope(overrides = {}) {
    return {
        version: 2,
        algorithm: 'A256GCM',
        nonce: crypto.randomBytes(12).toString('base64'),
        ciphertext: Buffer.alloc(32, 7).toString('base64'),
        messageId: crypto.randomBytes(18).toString('base64url'),
        sentAt: Date.now(),
        ...overrides
    };
}

function pairingRequestId() {
    return crypto.randomBytes(18).toString('base64url');
}

function createHarness(now = () => Date.now()) {
    const store = new FakeStore();
    const logger = { error() {}, warn() {}, info() {} };
    const protocol = new RelayProtocol({ store, logger, now });
    return { store, protocol };
}

function connect(protocol, ip = '127.0.0.1') {
    const socket = new FakeSocket();
    protocol.handleConnection(socket, { socket: { remoteAddress: ip } });
    return socket;
}

function lastMessageOfType(socket, type) {
    return socket.messages.filter(message => message.type === type).at(-1);
}

async function receive(protocol, socket, message) {
    const session = protocol.sessions.get(socket);
    await protocol.handleRawMessage(session, JSON.stringify(message));
}

async function register(protocol, socket, {
    deviceId,
    role,
    token,
    deviceName = deviceId,
    channel
}) {
    await receive(protocol, socket, {
        type: 'register',
        protocolVersion: 2,
        deviceId,
        deviceName,
        role,
        authToken: token,
        ...(channel ? { channel } : {})
    });
}

async function preparePairing(protocol, phone, desktop, {
    code = '123456',
    messageId = pairingRequestId(),
    serverPublicKey = PUBLIC_KEY_A,
    clientPublicKey = PUBLIC_KEY_B,
    registerCode = true
} = {}) {
    if (registerCode) {
        await receive(protocol, desktop, {
            type: 'register_code',
            code,
            pairingPublicKey: serverPublicKey
        });
        assert.equal(desktop.lastMessage().type, 'code_registered');
    }
    const pairingSessionId = desktop.lastMessage().pairingSessionId;
    await receive(protocol, phone, {
        type: 'verify_code',
        messageId,
        code,
        pairingPublicKey: clientPublicKey
    });
    return { messageId, pairingSessionId };
}

async function commitPreparedPairing(protocol, phone, desktop, transaction) {
    await receive(protocol, phone, {
        type: 'pairing_commit_client',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    await receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
}

test('匿名连接不能发现设备、转发消息或读取信任列表', async () => {
    const { protocol } = createHarness();
    const attacker = connect(protocol);

    for (const message of [
        { type: 'discover' },
        { type: 'relay', from: 'victim-pc', to: 'victim-phone', data: encryptedEnvelope() },
        { type: 'sync_trust_list' }
    ]) {
        await receive(protocol, attacker, message);
        assert.equal(attacker.lastMessage().code, 'AUTH_REQUIRED');
    }
});

test('首次注册固定角色，后续不能用同一身份切换角色', async () => {
    const { store, protocol } = createHarness();
    const first = connect(protocol);
    await register(protocol, first, { deviceId: DEVICE_A, role: 'server', token: TOKEN_A });

    assert.equal(first.lastMessage().type, 'registered');
    assert.equal(store.getDevice(DEVICE_A).authTokenHash, sha256(TOKEN_A));

    const attacker = connect(protocol);
    await register(protocol, attacker, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    assert.equal(attacker.lastMessage().code, 'AUTH_FAILED');
    assert.equal(attacker.closed.code, 1008);
    assert.equal(protocol.getPrimarySession(DEVICE_A).ws, first);
});

test('注册强制协议 v2，旧客户端明确收到升级错误并断开', async () => {
    const { protocol } = createHarness();
    const legacy = connect(protocol);
    await receive(protocol, legacy, {
        type: 'register',
        deviceId: 'legacy-device',
        deviceName: 'Legacy',
        role: 'client'
    });

    assert.equal(legacy.lastMessage().code, 'UPGRADE_REQUIRED');
    assert.equal(legacy.closed.code, 1008);
});

test('服务端只采用 socket 绑定身份，忽略伪造的 from', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await store.addPairing(DEVICE_A, DEVICE_B);

    await receive(protocol, phone, {
        type: 'relay',
        from: 'admin-device',
        to: DEVICE_B,
        data: encryptedEnvelope()
    });

    assert.deepEqual(desktop.lastMessage().type, 'relay');
    assert.equal(desktop.lastMessage().from, DEVICE_A);
});

test('未配对设备不能转发，已配对设备也不能发送明文业务消息', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });

    await receive(protocol, phone, { type: 'relay', to: DEVICE_B, data: encryptedEnvelope() });
    assert.equal(phone.lastMessage().code, 'NOT_PAIRED');

    await store.addPairing(DEVICE_A, DEVICE_B);
    await receive(protocol, phone, {
        type: 'relay',
        to: DEVICE_B,
        data: { type: 'clipboard', content: 'rm -rf', action: 'paste-enter', encrypted: false }
    });
    assert.equal(phone.lastMessage().code, 'ENCRYPTION_REQUIRED');
    assert.notEqual(desktop.lastMessage().type, 'relay');
});

test('发现与在线状态只暴露已配对设备', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const pairedDesktop = connect(protocol);
    const strangerDesktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, pairedDesktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await register(protocol, strangerDesktop, { deviceId: DEVICE_C, role: 'server', token: TOKEN_C });
    await store.addPairing(DEVICE_A, DEVICE_B);

    await receive(protocol, phone, { type: 'discover' });
    assert.deepEqual(phone.lastMessage().servers.map(server => server.deviceId), [DEVICE_B]);

    await receive(protocol, phone, {
        type: 'check_online_status',
        deviceIds: [DEVICE_B, DEVICE_C]
    });
    assert.deepEqual(phone.lastMessage().devices, [{ deviceId: DEVICE_B, online: true }]);
});

test('配对需要 6 位码、P-256 公钥，并只把公钥交给另一端', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A, deviceName: 'Phone' });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B, deviceName: 'Desktop' });

    await receive(protocol, desktop, {
        type: 'register_code',
        code: '1234',
        pairingPublicKey: PUBLIC_KEY_A,
        encryptionKey: 'must-not-be-accepted'
    });
    assert.equal(desktop.lastMessage().code, 'INVALID_PAIRING_REQUEST');

    await receive(protocol, desktop, {
        type: 'register_code',
        code: '12345678',
        pairingPublicKey: PUBLIC_KEY_A
    });
    assert.equal(desktop.lastMessage().code, 'INVALID_PAIRING_REQUEST');

    await receive(protocol, desktop, {
        type: 'register_code',
        code: 123456,
        pairingPublicKey: PUBLIC_KEY_A
    });
    assert.equal(desktop.lastMessage().code, 'INVALID_PAIRING_REQUEST');

    await receive(protocol, desktop, {
        type: 'register_code',
        code: '123456',
        pairingPublicKey: INVALID_CURVE_PUBLIC_KEY
    });
    assert.equal(desktop.lastMessage().code, 'INVALID_PAIRING_REQUEST');

    await receive(protocol, desktop, {
        type: 'register_code',
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_A
    });
    assert.equal(desktop.lastMessage().type, 'code_registered');
    const pairingSessionId = desktop.lastMessage().pairingSessionId;
    assert.match(pairingSessionId, /^[A-Za-z0-9_-]{32}$/);

    for (const invalidVerifyCode of ['1234', '12345678', 123456]) {
        await receive(protocol, phone, {
            type: 'verify_code',
            messageId: pairingRequestId(),
            code: invalidVerifyCode,
            pairingPublicKey: PUBLIC_KEY_B
        });
        assert.equal(phone.lastMessage().code, 'PAIRING_FAILED');
    }

    const requestMessageId = pairingRequestId();
    await receive(protocol, phone, {
        type: 'verify_code',
        messageId: requestMessageId,
        code: '123456',
        from: 'spoofed-device',
        deviceName: 'Spoofed Name',
        pairingPublicKey: PUBLIC_KEY_B
    });

    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(phone.lastMessage().type, 'pairing_prepare_client');
    assert.equal(phone.lastMessage().messageId, requestMessageId);
    assert.equal(phone.lastMessage().pairingSessionId, pairingSessionId);
    assert.equal(phone.lastMessage().server.pairingPublicKey, PUBLIC_KEY_A);
    assert.equal(phone.lastMessage().server.encryptionKey, undefined);
    assert.equal(desktop.lastMessage().type, 'pairing_prepare_server');
    assert.equal(desktop.lastMessage().client.deviceId, DEVICE_A);
    assert.equal(desktop.lastMessage().client.deviceName, 'Phone');
    assert.equal(desktop.lastMessage().client.pairingPublicKey, PUBLIC_KEY_B);
    assert.equal(desktop.lastMessage().pairingSessionId, pairingSessionId);
    assert.equal(desktop.lastMessage().serverPairingPublicKey, PUBLIC_KEY_A);
    assert.equal(desktop.messages.some(message => message.type === 'client_online'), false);
    assert.equal(phone.messages.some(message => message.type === 'server_online'), false);

    await receive(protocol, phone, {
        type: 'pairing_commit_client',
        messageId: requestMessageId,
        pairingSessionId
    });
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(desktop.messages.some(message => message.type === 'client_online'), false);
    assert.equal(phone.messages.some(message => message.type === 'server_online'), false);
    await receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: requestMessageId,
        pairingSessionId
    });
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);
    assert.equal(lastMessageOfType(phone, 'pairing_committed').messageId, requestMessageId);
    assert.equal(lastMessageOfType(desktop, 'pairing_committed').messageId, requestMessageId);
    assert.equal(
        desktop.messages.filter(message => message.type === 'client_online').length,
        1
    );
    assert.equal(
        phone.messages.filter(message => message.type === 'server_online').length,
        1
    );
    assert.ok(
        phone.messages.findIndex(message => message.type === 'pairing_committed')
            < phone.messages.findIndex(message => message.type === 'server_online')
    );
    assert.ok(
        desktop.messages.findIndex(message => message.type === 'pairing_committed')
            < desktop.messages.findIndex(message => message.type === 'client_online')
    );
});

test('verify_code 必须携带合法 messageId', async () => {
    const { protocol } = createHarness();
    const phone = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });

    for (const messageId of [undefined, 'too-short', `${'A'.repeat(15)}+`]) {
        await receive(protocol, phone, {
            type: 'verify_code',
            ...(messageId ? { messageId } : {}),
            code: '123456',
            pairingPublicKey: PUBLIC_KEY_B
        });
        assert.equal(phone.lastMessage().code, 'INVALID_PAIRING_REQUEST');
        assert.equal(phone.lastMessage().messageId, undefined);
    }
});

test('已取消事务的迟到 commit 不能恢复配对', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    await receive(protocol, phone, {
        type: 'pairing_abort',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId,
        reasonCode: 'LOCAL_SAVE_FAILED'
    });
    assert.equal(phone.lastMessage().type, 'pairing_aborted');
    assert.equal(phone.lastMessage().messageId, transaction.messageId);
    assert.equal(desktop.lastMessage().type, 'pairing_aborted');

    await receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    assert.equal(desktop.lastMessage().code, 'PAIRING_TRANSACTION_INVALID');
    assert.equal(desktop.lastMessage().messageId, transaction.messageId);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
});

test('重复 commit 被拒绝但不会破坏仍在等待另一端的事务', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);
    const clientCommit = {
        type: 'pairing_commit_client',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    };

    await receive(protocol, phone, clientCommit);
    await receive(protocol, phone, clientCommit);
    assert.equal(phone.lastMessage().code, 'PAIRING_COMMIT_REPLAYED');
    assert.equal(phone.lastMessage().messageId, transaction.messageId);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);

    await receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);
    assert.equal(lastMessageOfType(phone, 'pairing_committed').messageId, transaction.messageId);
});

test('commit 必须来自 prepare 绑定的原始 primary socket', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const attacker = connect(protocol, '203.0.113.50');
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, attacker, { deviceId: DEVICE_C, role: 'client', token: TOKEN_C });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    await receive(protocol, attacker, {
        type: 'pairing_commit_client',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    assert.equal(attacker.lastMessage().code, 'PAIRING_TRANSACTION_INVALID');
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);

    await commitPreparedPairing(protocol, phone, desktop, transaction);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);
});

test('同一设备有 pending transaction 时不允许第二个事务且不消费新码', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await preparePairing(protocol, phone, desktop);
    await receive(protocol, desktop, {
        type: 'register_code',
        code: '654321',
        pairingPublicKey: PUBLIC_KEY_A
    });
    const secondSessionId = desktop.lastMessage().pairingSessionId;
    const secondMessageId = pairingRequestId();

    await receive(protocol, phone, {
        type: 'verify_code',
        messageId: secondMessageId,
        code: '654321',
        pairingPublicKey: PUBLIC_KEY_B
    });

    assert.equal(phone.lastMessage().code, 'PAIRING_IN_PROGRESS');
    assert.equal(phone.lastMessage().messageId, secondMessageId);
    assert.equal(protocol.pairingCodes.get('654321').pairingSessionId, secondSessionId);
    assert.equal(protocol.pendingPairings.size, 1);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
});

test('配对事务超时会通知双端且不写入信任关系', async () => {
    let now = 1_000;
    const { store, protocol } = createHarness(() => now);
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    now += PAIRING_TRANSACTION_TTL_MS + 1;
    protocol.prune();

    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(phone.lastMessage().type, 'pairing_aborted');
    assert.equal(phone.lastMessage().reasonCode, 'PAIRING_TIMEOUT');
    assert.equal(phone.lastMessage().messageId, transaction.messageId);
    assert.equal(desktop.lastMessage().type, 'pairing_aborted');
});

test('配对的 30 秒期限覆盖持久化阶段，超时后等写入返回再安全回滚', async () => {
    let now = 1_000;
    const { store, protocol } = createHarness(() => now);
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    const originalAddPairing = store.addPairing.bind(store);
    let releaseWrite;
    const writeGate = new Promise(resolve => { releaseWrite = resolve; });
    store.addPairing = async (...args) => {
        await writeGate;
        return originalAddPairing(...args);
    };

    await receive(protocol, phone, {
        type: 'pairing_commit_client',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    const serverCommit = receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    await new Promise(resolve => setImmediate(resolve));

    now += PAIRING_TRANSACTION_TTL_MS + 1;
    protocol.prune();
    const pending = protocol.pendingPairings.get(transaction.pairingSessionId);
    assert.equal(pending.status, 'cancelling');
    assert.equal(phone.messages.some(message => message.type === 'pairing_aborted'), false);

    await receive(protocol, phone, { type: 'sync_trust_list' });
    assert.deepEqual(phone.lastMessage().pendingPairings, [{
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId,
        peerDeviceId: DEVICE_B,
        status: 'cancelling',
        expiresAt: pending.expiresAt
    }]);

    releaseWrite();
    await serverCommit;
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(phone.lastMessage().type, 'pairing_aborted');
    assert.equal(phone.lastMessage().reasonCode, 'PAIRING_TIMEOUT');
});

test('向任一端发送 prepare 失败都会取消事务', async () => {
    for (const failedSide of ['phone', 'desktop']) {
        const { store, protocol } = createHarness();
        const phone = connect(protocol);
        const desktop = connect(protocol);
        await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
        await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
        await receive(protocol, desktop, {
            type: 'register_code',
            code: '123456',
            pairingPublicKey: PUBLIC_KEY_A
        });
        const messageId = pairingRequestId();
        (failedSide === 'phone' ? phone : desktop).failMessageTypes.add(
            failedSide === 'phone' ? 'pairing_prepare_client' : 'pairing_prepare_server'
        );

        await receive(protocol, phone, {
            type: 'verify_code',
            messageId,
            code: '123456',
            pairingPublicKey: PUBLIC_KEY_B
        });

        assert.equal(protocol.pendingPairings.size, 0, failedSide);
        assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false, failedSide);
        const survivingSocket = failedSide === 'phone' ? desktop : phone;
        assert.equal(survivingSocket.lastMessage().type, 'pairing_aborted', failedSide);
        assert.equal(survivingSocket.lastMessage().messageId, messageId, failedSide);
    }
});

test('持久化失败会取消双端 provisional 且不留下关系', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);
    store.addPairing = async () => { throw new Error('disk full'); };

    await commitPreparedPairing(protocol, phone, desktop, transaction);

    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(phone.lastMessage().type, 'pairing_aborted');
    assert.equal(phone.lastMessage().reasonCode, 'PAIRING_STORE_FAILED');
    assert.equal(phone.lastMessage().messageId, transaction.messageId);
    assert.equal(desktop.lastMessage().type, 'pairing_aborted');
});

test('rename 后首次目录 fsync 失败会重试成功，双端只收到 final', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-protocol-commit-'));
    const dataFile = path.join(root, 'trust.json');
    const backupDir = path.join(root, 'backups');
    let failDirectorySync = false;
    const store = new TrustStore({
        dataFile,
        backupDir,
        atomicWriter: (target, database) => atomicWriteJson(target, database, {
            syncDirectoryFn: async () => {
                if (!failDirectorySync) return;
                failDirectorySync = false;
                const error = new Error('simulated directory fsync failure');
                error.code = 'EIO';
                throw error;
            }
        })
    });
    await store.init();
    t.after(async () => {
        await store.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    const logger = { error() {}, warn() {}, info() {} };
    const protocol = new RelayProtocol({ store, logger });
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    failDirectorySync = true;
    await commitPreparedPairing(protocol, phone, desktop, transaction);

    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);
    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(lastMessageOfType(phone, 'pairing_committed').messageId, transaction.messageId);
    assert.equal(lastMessageOfType(desktop, 'pairing_committed').messageId, transaction.messageId);
    assert.equal(phone.messages.some(message => message.type === 'pairing_aborted'), false);
    assert.equal(desktop.messages.some(message => message.type === 'pairing_aborted'), false);

    const onDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.equal(onDisk.pairings.some(pairing => pairing.status === 'active'), true);
    const restarted = new TrustStore({ dataFile, backupDir });
    await restarted.init();
    assert.equal(restarted.isPaired(DEVICE_A, DEVICE_B), true);
    await restarted.close();
});

test('rename 前写入失败时双端收到 abort，内存和重启后均无配对关系', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-protocol-reject-'));
    const dataFile = path.join(root, 'trust.json');
    const backupDir = path.join(root, 'backups');
    let failBeforeRename = false;
    const store = new TrustStore({
        dataFile,
        backupDir,
        atomicWriter: async (target, database) => {
            if (failBeforeRename) throw new Error('simulated pre-rename failure');
            return atomicWriteJson(target, database, { syncDirectoryFn: async () => {} });
        }
    });
    await store.init();
    t.after(async () => {
        await store.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    const logger = { error() {}, warn() {}, info() {} };
    const protocol = new RelayProtocol({ store, logger });
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    failBeforeRename = true;
    await commitPreparedPairing(protocol, phone, desktop, transaction);

    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(phone.lastMessage().type, 'pairing_aborted');
    assert.equal(desktop.lastMessage().type, 'pairing_aborted');
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, 'utf8')).pairings, []);

    const restarted = new TrustStore({ dataFile, backupDir });
    await restarted.init();
    assert.equal(restarted.isPaired(DEVICE_A, DEVICE_B), false);
    await restarted.close();
});

test('store 提交后 final 任一端发送失败仍保留信任关系', async () => {
    for (const failedSide of ['phone', 'desktop']) {
        const { store, protocol } = createHarness();
        const phone = connect(protocol);
        const desktop = connect(protocol);
        await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
        await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
        const transaction = await preparePairing(protocol, phone, desktop);
        (failedSide === 'phone' ? phone : desktop).failMessageTypes.add('pairing_committed');

        await commitPreparedPairing(protocol, phone, desktop, transaction);

        assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true, failedSide);
        assert.equal(protocol.pendingPairings.size, 0, failedSide);
        const survivingSocket = failedSide === 'phone' ? desktop : phone;
        assert.equal(
            lastMessageOfType(survivingSocket, 'pairing_committed').messageId,
            transaction.messageId,
            failedSide
        );
        assert.equal(
            survivingSocket.messages.some(message => message.type === 'pairing_aborted'),
            false,
            failedSide
        );
    }
});

test('已配对设备必须先 unpair，拒绝时不消费有效配对码', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await store.addPairing(DEVICE_A, DEVICE_B);
    await receive(protocol, desktop, {
        type: 'register_code',
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_A
    });
    const pairingSessionId = desktop.lastMessage().pairingSessionId;
    const messageId = pairingRequestId();

    await receive(protocol, phone, {
        type: 'verify_code',
        messageId,
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_B
    });

    assert.equal(phone.lastMessage().code, 'ALREADY_PAIRED');
    assert.equal(phone.lastMessage().messageId, messageId);
    assert.equal(protocol.pairingCodes.get('123456').pairingSessionId, pairingSessionId);
    assert.equal(protocol.pendingPairings.size, 0);
});

test('错误配对码按设备限速，不能无限枚举', async () => {
    const { protocol } = createHarness();
    const phone = connect(protocol, '203.0.113.5');
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });

    for (let index = 0; index < 5; index += 1) {
        await receive(protocol, phone, {
            type: 'verify_code',
            messageId: pairingRequestId(),
            code: `99999${index}`,
            pairingPublicKey: PUBLIC_KEY_B
        });
        assert.equal(phone.lastMessage().code, 'PAIRING_FAILED');
    }
    await receive(protocol, phone, {
        type: 'verify_code',
        messageId: pairingRequestId(),
        code: '999999',
        pairingPublicKey: PUBLIC_KEY_B
    });
    assert.equal(phone.lastMessage().code, 'RATE_LIMITED');
});

test('不能解除未配对设备，解除成功只影响指定关系', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await store.addPairing(DEVICE_A, DEVICE_B);
    await store.updateDevice(DEVICE_C, { role: 'server', name: 'Other' });

    await receive(protocol, phone, { type: 'unpair_device', targetDeviceId: DEVICE_C });
    assert.equal(phone.lastMessage().code, 'NOT_PAIRED');
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);

    await receive(protocol, phone, { type: 'unpair_device', targetDeviceId: DEVICE_B });
    assert.equal(phone.lastMessage().type, 'unpair_success');
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(desktop.lastMessage().type, 'device_unpaired');
    assert.equal(desktop.lastMessage().from, DEVICE_A);
});

test('身份与加密信封校验拒绝含糊或超限输入', () => {
    const canonical = encryptedEnvelope();
    assert.deepEqual(parseDeviceIdentity('phone-123456_sync'), {
        principalId: 'phone-123456',
        channel: 'sync'
    });
    assert.equal(parseDeviceIdentity('../etc/passwd'), null);
    assert.equal(isEncryptedEnvelope(encryptedEnvelope()), true);
    assert.equal(isEncryptedEnvelope(encryptedEnvelope({ nonce: Buffer.alloc(8).toString('base64') })), false);
    assert.equal(isEncryptedEnvelope({ ...canonical, nonce: `${canonical.nonce}!!!!` }), false);
    assert.equal(isEncryptedEnvelope({ type: 'clipboard', encrypted: false }), false);
});

test('设备 ID 由认证令牌确定性派生，不匹配的 ID 不能注册', async () => {
    assert.equal(derivePrincipalId(TOKEN_A), DEVICE_A);
    assert.equal(derivePrincipalId(TOKEN_B), DEVICE_B);

    const { store, protocol } = createHarness();
    const invalid = connect(protocol);
    await register(protocol, invalid, {
        deviceId: DEVICE_B,
        role: 'client',
        token: TOKEN_A
    });
    assert.equal(invalid.lastMessage().code, 'INVALID_REGISTRATION');
    assert.equal(store.getDevice(DEVICE_B), null);

    const sync = connect(protocol);
    await register(protocol, sync, {
        deviceId: `${DEVICE_A}_sync`,
        role: 'client',
        token: TOKEN_A,
        channel: 'sync'
    });
    assert.equal(sync.lastMessage().type, 'registered');
    assert.equal(sync.lastMessage().deviceId, DEVICE_A);
    assert.equal(sync.lastMessage().channel, 'sync');
});

test('同一 WebSocket 上的注册与后续消息严格按接收顺序处理', async () => {
    const { protocol } = createHarness();
    const desktop = connect(protocol);

    desktop.emit('message', JSON.stringify({
        type: 'register',
        protocolVersion: 2,
        deviceId: DEVICE_A,
        deviceName: 'Desktop',
        role: 'server',
        authToken: TOKEN_A
    }));
    desktop.emit('message', JSON.stringify({
        type: 'register_code',
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_A
    }));

    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
        desktop.messages.slice(1).map(message => message.type),
        ['registered', 'code_registered']
    );
});

test('串行消息队列有硬上限，不会被单连接无限堆积', async () => {
    const { store, protocol } = createHarness();
    const socket = connect(protocol);
    const originalUpdateDevice = store.updateDevice.bind(store);
    let releaseRegistration;
    const registrationGate = new Promise(resolve => { releaseRegistration = resolve; });
    store.updateDevice = async (...args) => {
        await registrationGate;
        return originalUpdateDevice(...args);
    };

    socket.emit('message', JSON.stringify({
        type: 'register',
        protocolVersion: 2,
        deviceId: DEVICE_A,
        deviceName: 'Phone',
        role: 'client',
        authToken: TOKEN_A
    }));
    await new Promise(resolve => setImmediate(resolve));
    for (let index = 0; index < 65; index += 1) {
        socket.emit('message', JSON.stringify({ type: 'heartbeat' }));
    }

    assert.equal(socket.closed.code, 1013);
    assert.equal(protocol.sessions.get(socket).invalidated, true);
    releaseRegistration();
    await protocol.sessions.get(socket).messageQueue;
    assert.equal(protocol.getPrimarySession(DEVICE_A), null);
    assert.equal(protocol.sessionsByKey.has(protocol.sessionKey(DEVICE_A, 'primary')), false);
});

test('一次性配对码在并发验证时只能被一个客户端消费', async () => {
    const { store, protocol } = createHarness();
    const desktop = connect(protocol);
    const firstPhone = connect(protocol, '203.0.113.10');
    const secondPhone = connect(protocol, '203.0.113.11');
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await register(protocol, firstPhone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, secondPhone, { deviceId: DEVICE_C, role: 'client', token: TOKEN_C });
    await receive(protocol, desktop, {
        type: 'register_code',
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_A
    });

    const originalAddPairing = store.addPairing.bind(store);
    let releaseWrite;
    const writeGate = new Promise(resolve => { releaseWrite = resolve; });
    let addPairingCalls = 0;
    store.addPairing = async (...args) => {
        addPairingCalls += 1;
        await writeGate;
        return originalAddPairing(...args);
    };

    const firstMessageId = pairingRequestId();
    const pairingSessionId = desktop.lastMessage().pairingSessionId;
    const firstAttempt = receive(protocol, firstPhone, {
        type: 'verify_code',
        messageId: firstMessageId,
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_B
    });
    await new Promise(resolve => setImmediate(resolve));
    const secondAttempt = receive(protocol, secondPhone, {
        type: 'verify_code',
        messageId: pairingRequestId(),
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_B
    });
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all([firstAttempt, secondAttempt]);

    assert.equal(addPairingCalls, 0);
    assert.equal(firstPhone.lastMessage().type, 'pairing_prepare_client');
    assert.equal(secondPhone.lastMessage().code, 'PAIRING_FAILED');

    await receive(protocol, firstPhone, {
        type: 'pairing_commit_client',
        messageId: firstMessageId,
        pairingSessionId
    });
    const serverCommit = receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: firstMessageId,
        pairingSessionId
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(addPairingCalls, 1);
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    releaseWrite();
    await serverCommit;
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);
    assert.equal(lastMessageOfType(firstPhone, 'pairing_committed').messageId, firstMessageId);
});

test('配对持久化期间任一端断开时不会留下半配对关系', async () => {
    for (const disconnectedSide of ['phone', 'desktop']) {
        const { store, protocol } = createHarness();
        const desktop = connect(protocol);
        const phone = connect(protocol);
        await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
        await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
        const transaction = await preparePairing(protocol, phone, desktop);

        const originalAddPairing = store.addPairing.bind(store);
        let releaseWrite;
        const writeGate = new Promise(resolve => { releaseWrite = resolve; });
        store.addPairing = async (...args) => {
            await writeGate;
            return originalAddPairing(...args);
        };

        await receive(protocol, phone, {
            type: 'pairing_commit_client',
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId
        });
        const pairingAttempt = receive(protocol, desktop, {
            type: 'pairing_commit_server',
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId
        });
        await new Promise(resolve => setImmediate(resolve));
        (disconnectedSide === 'phone' ? phone : desktop).close(1000, 'network lost');
        releaseWrite();
        await pairingAttempt;

        assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false, disconnectedSide);
        const survivingSocket = disconnectedSide === 'phone' ? desktop : phone;
        assert.equal(survivingSocket.lastMessage().type, 'pairing_aborted', disconnectedSide);
    }
});

test('add 成功后若取消回滚失败，不得下发 abort 误删端上密钥', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    const originalAddPairing = store.addPairing.bind(store);
    let releaseWrite;
    const writeGate = new Promise(resolve => { releaseWrite = resolve; });
    store.addPairing = async (...args) => {
        await writeGate;
        return originalAddPairing(...args);
    };
    store.removePairing = async () => { throw new Error('rollback disk failure'); };

    await receive(protocol, phone, {
        type: 'pairing_commit_client',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    const serverCommit = receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    await new Promise(resolve => setImmediate(resolve));
    phone.close(1000, 'network lost during store write');
    releaseWrite();
    await serverCommit;

    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), true);
    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(lastMessageOfType(desktop, 'pairing_committed').messageId, transaction.messageId);
    assert.equal(
        desktop.messages.some(message => message.type === 'pairing_aborted'),
        false
    );
});

test('旧连接持久化未决时，新连接可见事务且在终态后严格收敛', async () => {
    for (const rollbackFails of [false, true]) {
        const { store, protocol } = createHarness();
        const phone = connect(protocol);
        const desktop = connect(protocol);
        const unrelated = connect(protocol);
        await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
        await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
        await register(protocol, unrelated, { deviceId: DEVICE_C, role: 'client', token: TOKEN_C });
        const transaction = await preparePairing(protocol, phone, desktop);
        const expiresAt = protocol.pendingPairings.get(transaction.pairingSessionId).expiresAt;

        const originalAddPairing = store.addPairing.bind(store);
        let releaseWrite;
        const writeGate = new Promise(resolve => { releaseWrite = resolve; });
        store.addPairing = async (...args) => {
            await writeGate;
            return originalAddPairing(...args);
        };
        if (rollbackFails) {
            store.removePairing = async () => { throw new Error('rollback disk failure'); };
        }

        await receive(protocol, phone, {
            type: 'pairing_commit_client',
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId
        });
        const serverCommit = receive(protocol, desktop, {
            type: 'pairing_commit_server',
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId
        });
        await new Promise(resolve => setImmediate(resolve));

        await receive(protocol, phone, { type: 'sync_trust_list' });
        assert.equal(phone.lastMessage().pendingPairings[0].status, 'committing', rollbackFails);

        const replacementPhone = connect(protocol);
        await register(protocol, replacementPhone, {
            deviceId: DEVICE_A,
            role: 'client',
            token: TOKEN_A,
            deviceName: 'replacement phone'
        });
        await receive(protocol, replacementPhone, { type: 'sync_trust_list' });
        const unresolved = replacementPhone.lastMessage();
        assert.deepEqual(unresolved.devices, [], rollbackFails);
        assert.deepEqual(unresolved.pendingPairings, [{
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId,
            peerDeviceId: DEVICE_B,
            status: 'cancelling',
            expiresAt
        }], rollbackFails);

        await receive(protocol, unrelated, { type: 'sync_trust_list' });
        assert.deepEqual(unrelated.lastMessage().pendingPairings, [], rollbackFails);

        releaseWrite();
        await serverCommit;
        await receive(protocol, replacementPhone, { type: 'sync_trust_list' });
        const terminal = replacementPhone.lastMessage();
        assert.deepEqual(terminal.pendingPairings, [], rollbackFails);
        assert.equal(
            terminal.devices.some(device => device.id === DEVICE_B),
            rollbackFails,
            rollbackFails
        );
        assert.equal(store.isPaired(DEVICE_A, DEVICE_B), rollbackFails, rollbackFails);
    }
});

test('回滚写入在落盘后报错时，以实际信任库状态判定为已回滚', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    const transaction = await preparePairing(protocol, phone, desktop);

    const originalAddPairing = store.addPairing.bind(store);
    const originalRemovePairing = store.removePairing.bind(store);
    let releaseWrite;
    const writeGate = new Promise(resolve => { releaseWrite = resolve; });
    store.addPairing = async (...args) => {
        await writeGate;
        return originalAddPairing(...args);
    };
    store.removePairing = async (...args) => {
        await originalRemovePairing(...args);
        throw new Error('post-commit reporting failure');
    };

    await receive(protocol, phone, {
        type: 'pairing_commit_client',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    const serverCommit = receive(protocol, desktop, {
        type: 'pairing_commit_server',
        messageId: transaction.messageId,
        pairingSessionId: transaction.pairingSessionId
    });
    await new Promise(resolve => setImmediate(resolve));
    phone.close(1000, 'network lost during store write');
    releaseWrite();
    await serverCommit;

    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.equal(protocol.pendingPairings.size, 0);
    assert.equal(desktop.lastMessage().type, 'pairing_aborted');
});

test('sync_trust_list 每次请求只下发一次响应', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await store.addPairing(DEVICE_A, DEVICE_B);
    const responseStart = phone.messages.length;

    await receive(protocol, phone, { type: 'sync_trust_list' });

    const responses = phone.messages.slice(responseStart);
    assert.equal(responses.length, 1);
    assert.equal(responses[0].type, 'trust_list');
    assert.deepEqual(responses[0].pendingPairings, []);
});

test('配对码只属于创建它的服务端连接', async () => {
    const { store, protocol } = createHarness();
    const firstDesktopSession = connect(protocol);
    const phone = connect(protocol);
    await register(protocol, firstDesktopSession, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await receive(protocol, firstDesktopSession, {
        type: 'register_code',
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_A
    });

    const replacementDesktopSession = connect(protocol);
    await register(protocol, replacementDesktopSession, {
        deviceId: DEVICE_B,
        role: 'server',
        token: TOKEN_B
    });
    await receive(protocol, phone, {
        type: 'verify_code',
        messageId: pairingRequestId(),
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_B
    });

    assert.equal(phone.lastMessage().code, 'PAIRING_FAILED');
    assert.equal(store.isPaired(DEVICE_A, DEVICE_B), false);
    assert.notEqual(replacementDesktopSession.lastMessage().type, 'pairing_prepare_server');
});

test('被新连接替换的旧会话不能继续执行操作', async () => {
    const { protocol } = createHarness();
    const oldSessionSocket = connect(protocol);
    await register(protocol, oldSessionSocket, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });

    // 模拟真实 WebSocket 的关闭握手：close 不会立即触发 close 事件。
    oldSessionSocket.close = function close(code, reason) {
        this.closed = { code, reason };
        this.readyState = 2;
    };

    const replacementSocket = connect(protocol);
    await register(protocol, replacementSocket, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await receive(protocol, oldSessionSocket, {
        type: 'register_code',
        code: '123456',
        pairingPublicKey: PUBLIC_KEY_A
    });

    assert.equal(protocol.pairingCodes.size, 0);
    assert.equal(protocol.allSessions.has(protocol.sessions.get(oldSessionSocket)), false);
});

test('中继接收成功和失败都携带原密文的 messageId', async () => {
    const { store, protocol } = createHarness();
    const phone = connect(protocol);
    const desktop = connect(protocol);
    await register(protocol, phone, { deviceId: DEVICE_A, role: 'client', token: TOKEN_A });
    await register(protocol, desktop, { deviceId: DEVICE_B, role: 'server', token: TOKEN_B });
    await store.addPairing(DEVICE_A, DEVICE_B);

    const acceptedEnvelope = encryptedEnvelope();
    await receive(protocol, phone, {
        type: 'relay',
        to: DEVICE_B,
        data: acceptedEnvelope
    });
    assert.deepEqual(phone.lastMessage(), {
        type: 'relay_accepted',
        messageId: acceptedEnvelope.messageId
    });

    desktop.close(1000, 'test offline');
    const rejectedEnvelope = encryptedEnvelope();
    await receive(protocol, phone, {
        type: 'relay',
        to: DEVICE_B,
        messageId: encryptedEnvelope().messageId,
        data: rejectedEnvelope
    });
    assert.equal(phone.lastMessage().type, 'error');
    assert.equal(phone.lastMessage().code, 'TARGET_OFFLINE');
    assert.equal(phone.lastMessage().messageId, rejectedEnvelope.messageId);
});

test('未注册的匿名连接也会被心跳超时清理', () => {
    let now = 1_000;
    const { protocol } = createHarness(() => now);
    const anonymous = connect(protocol);

    now = 2_001;
    protocol.closeStaleSessions(1_000);

    assert.equal(anonymous.closed.code, 1000);
    assert.equal(protocol.allSessions.size, 0);
});
