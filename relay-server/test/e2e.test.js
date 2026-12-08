'use strict';

// 端到端测试：启动真实中继，用脚本客户端扮演手机和电脑，
// 覆盖「配对 → 加密发送 → 电脑回执」这条用户主链路及其失败分支。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createApplication } = require('../server');
const {
    ScriptedPeer,
    decryptPayload,
    deriveDeviceId,
    deriveSharedKey,
    encryptPayload,
    pair
} = require('./support/scripted-peer');

async function withRelay(callback) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-e2e-'));
    const app = await createApplication({
        allowInsecure: true,
        dataFile: path.join(directory, 'trust.json'),
        backupDir: path.join(directory, 'backups'),
        logger: { info() {}, warn() {}, error() {} }
    });
    await app.listen(0, '127.0.0.1');
    const peers = [];
    const track = (peer) => {
        peers.push(peer);
        return peer;
    };
    try {
        await callback({
            phone: (options) => track(ScriptedPeer.phone(app.server.address().port, options)),
            desktop: (options) => track(ScriptedPeer.desktop(app.server.address().port, options))
        });
    } finally {
        await Promise.all(peers.map((peer) => peer.disconnect()));
        await app.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
}

async function pairedPhoneAndDesktop(relay) {
    const desktop = await relay.desktop().connect();
    const phone = await relay.phone().connect();
    await pair(phone, desktop);
    return { phone, desktop };
}

test('配对后手机发送文字，电脑解密出原文并回成功回执', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);

        const sentId = phone.sendSecure(desktop.deviceId, {
            type: 'clipboard',
            content: '你好，落笔',
            action: 'paste-enter'
        });
        const accepted = await phone.waitFor('relay_accepted');
        assert.equal(accepted.messageId, sentId);

        const received = await desktop.receiveSecure();
        assert.equal(received.from, phone.deviceId);
        assert.equal(received.messageId, sentId);
        assert.deepEqual(received.payload, {
            type: 'clipboard',
            content: '你好，落笔',
            action: 'paste-enter'
        });

        desktop.sendSecure(phone.deviceId, { type: 'ack', replyTo: received.messageId });
        const ack = await phone.receiveSecure();
        assert.equal(ack.from, desktop.deviceId);
        assert.deepEqual(ack.payload, { type: 'ack', replyTo: sentId });
    });
});

test('电脑粘贴失败时，手机立即收到带原因的失败回执', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);

        const sentId = phone.sendSecure(desktop.deviceId, {
            type: 'clipboard',
            content: '内容',
            action: 'paste'
        });
        const received = await desktop.receiveSecure();
        desktop.sendSecure(phone.deviceId, {
            type: 'delivery_failed',
            replyTo: received.messageId,
            code: 'ACCESSIBILITY_DENIED'
        });

        const failure = await phone.receiveSecure();
        assert.deepEqual(failure.payload, {
            type: 'delivery_failed',
            replyTo: sentId,
            code: 'ACCESSIBILITY_DENIED'
        });
    });
});

test('电脑离线时，手机发送立即得到 TARGET_OFFLINE，并能定位到是哪一条', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);
        await desktop.disconnect();
        await phone.waitFor('server_offline');

        const sentId = phone.sendSecure(desktop.deviceId, {
            type: 'clipboard',
            content: '内容',
            action: 'paste'
        });
        const error = await phone.waitFor('error');
        assert.equal(error.code, 'TARGET_OFFLINE');
        assert.equal(error.messageId, sentId);
    });
});

test('电脑上线、下线会通知已配对的手机，在线列表随之变化', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);

        phone.send({ type: 'discover' });
        const online = await phone.waitFor('server_list');
        assert.deepEqual(online.servers.map((server) => server.deviceId), [desktop.deviceId]);

        await desktop.disconnect();
        const offline = await phone.waitFor('server_offline');
        assert.equal(offline.serverId, desktop.deviceId);
        phone.send({ type: 'discover' });
        assert.deepEqual((await phone.waitFor('server_list')).servers, []);

        await desktop.connect();
        const back = await phone.waitFor('server_online');
        assert.equal(back.serverId, desktop.deviceId);
    });
});

test('手机断线重连后不用重新配对，沿用原密钥继续收发', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);

        await phone.disconnect();
        await desktop.waitFor('client_offline');
        await phone.connect();
        await desktop.waitFor('client_online');

        phone.send({ type: 'sync_trust_list' });
        const trust = await phone.waitFor('trust_list');
        assert.deepEqual(trust.devices.map((device) => device.id), [desktop.deviceId]);

        phone.sendSecure(desktop.deviceId, { type: 'clipboard', content: '重连后', action: 'paste' });
        assert.equal((await desktop.receiveSecure()).payload.content, '重连后');
    });
});

test('错误的配对码不会建立配对，之后的转发被拒绝', async () => {
    await withRelay(async (relay) => {
        const desktop = await relay.desktop().connect();
        const phone = await relay.phone().connect();
        await desktop.offerPairingCode('482913');

        const result = await phone.submitPairingCode('000000');
        assert.equal(result.type, 'error');

        phone.sharedKeys.set(desktop.deviceId, '00'.repeat(32));
        phone.sendSecure(desktop.deviceId, { type: 'clipboard', content: '内容', action: 'paste' });
        assert.equal((await phone.waitFor('error')).code, 'NOT_PAIRED');
    });
});

test('未配对的第三台手机无法向电脑转发', async () => {
    await withRelay(async (relay) => {
        const { desktop } = await pairedPhoneAndDesktop(relay);
        const stranger = await relay.phone({ deviceName: '陌生手机' }).connect();

        stranger.sharedKeys.set(desktop.deviceId, '11'.repeat(32));
        stranger.sendSecure(desktop.deviceId, { type: 'clipboard', content: '内容', action: 'paste' });
        assert.equal((await stranger.waitFor('error')).code, 'NOT_PAIRED');
    });
});

test('明文业务消息被中继拒绝', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);
        phone.send({
            type: 'relay',
            to: desktop.deviceId,
            data: { type: 'clipboard', content: '明文', action: 'paste' }
        });
        assert.equal((await phone.waitFor('error')).code, 'ENCRYPTION_REQUIRED');
    });
});

test('接收端拒绝被篡改的密文和重放的消息', async () => {
    await withRelay(async (relay) => {
        const { phone, desktop } = await pairedPhoneAndDesktop(relay);
        const key = phone.sharedKeys.get(desktop.deviceId);
        const envelope = encryptPayload(key, phone.deviceId, desktop.deviceId, {
            type: 'clipboard',
            content: '内容',
            action: 'paste'
        });

        // 收件人被改写：附加认证数据不同，认证失败
        assert.throws(() => decryptPayload(key, phone.deviceId, 'f'.repeat(32), envelope, new Set()));

        const tampered = { ...envelope, ciphertext: Buffer.alloc(40).toString('base64') };
        assert.throws(() => decryptPayload(key, phone.deviceId, desktop.deviceId, tampered, new Set()));

        const seen = new Set();
        decryptPayload(key, phone.deviceId, desktop.deviceId, envelope, seen);
        assert.throws(
            () => decryptPayload(key, phone.deviceId, desktop.deviceId, envelope, seen),
            /重复消息/
        );
    });
});

const VECTOR = {
    key: '17630e034c4b0981d74c475067538ce48c1b05b29b5dc33c85f7272ff5eb4844',
    ciphertext:
        'p5qPmW5OHZ+iH/M4JsmYci3+J/Tk4OYe8tK9X06EGyRFwpSJkm3k731hUX6zrD2TPUypW/W0TVuhzCV4mAJ5FZvlltJO6zxB'
};

function publicKeyOf(privateKeyHex) {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(privateKeyHex, 'hex'));
    return ecdh.getPublicKey().toString('base64');
}

// 这组固定向量同时写在桌面端的 Rust 测试里（desktop-shared/src/services/relay_crypto.rs）。
// 两边任何一方改动密钥派生或信封格式，对应测试都会失败。
test('密钥派生与信封加密符合跨端固定向量', () => {
    const phonePrivate = '11'.repeat(32);
    const desktopPrivate = '22'.repeat(32);
    const phonePublic = publicKeyOf(phonePrivate);
    const desktopPublic = publicKeyOf(desktopPrivate);
    const phoneId = deriveDeviceId('A'.repeat(43));
    const desktopId = deriveDeviceId('B'.repeat(43));
    assert.equal(phoneId, '822b8f6d9b2a5c90775c01f60eb4fc97');

    const key = deriveSharedKey(phonePrivate, desktopPublic, phoneId, desktopId);
    assert.equal(deriveSharedKey(desktopPrivate, phonePublic, desktopId, phoneId), key);
    assert.equal(key, VECTOR.key);

    const envelope = encryptPayload(
        key,
        phoneId,
        desktopId,
        { type: 'clipboard', content: '你好', action: 'paste' },
        { nonce: Buffer.alloc(12, 7), messageId: 'fixed-vector-message-id', sentAt: 1783785600000 }
    );
    assert.equal(envelope.ciphertext, VECTOR.ciphertext);
});
