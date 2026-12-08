'use strict';

// 协议 v2 的脚本客户端：在测试里扮演手机（client）或电脑（server），
// 通过真实 WebSocket 连接中继，走与四端相同的注册、配对、加密收发流程。

const crypto = require('node:crypto');
const WebSocket = require('ws');

const PROTOCOL_VERSION = 2;
const ALGORITHM = 'A256GCM';
const DEFAULT_TIMEOUT_MS = 3000;

function generateAuthToken() {
    return crypto.randomBytes(32).toString('base64url');
}

function deriveDeviceId(authToken) {
    return crypto
        .createHash('sha256')
        .update(`nextype-device-v2\0${authToken}`, 'utf8')
        .digest('hex')
        .slice(0, 32);
}

function generatePairingKeypair() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
        privateKeyHex: ecdh.getPrivateKey('hex').padStart(64, '0'),
        publicKey: ecdh.getPublicKey().toString('base64')
    };
}

function deriveSharedKey(privateKeyHex, peerPublicKeyBase64, localDeviceId, peerDeviceId) {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(privateKeyHex, 'hex'));
    const shared = ecdh.computeSecret(Buffer.from(peerPublicKeyBase64, 'base64'));
    const [first, second] = [localDeviceId, peerDeviceId].sort();
    const salt = crypto.createHash('sha256').update(`${first}\0${second}`, 'utf8').digest();
    return Buffer.from(crypto.hkdfSync('sha256', shared, salt, 'nextype-e2e-v2', 32)).toString('hex');
}

function additionalData(from, to, messageId, sentAt) {
    return Buffer.from(`nextype-relay-v2|${from}|${to}|${messageId}|${sentAt}`, 'utf8');
}

function encryptPayload(keyHex, from, to, payload, overrides = {}) {
    const nonce = overrides.nonce || crypto.randomBytes(12);
    const messageId = overrides.messageId || crypto.randomBytes(18).toString('base64url');
    const sentAt = overrides.sentAt ?? Date.now();
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), nonce);
    cipher.setAAD(additionalData(from, to, messageId, sentAt));
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return {
        version: PROTOCOL_VERSION,
        algorithm: ALGORITHM,
        nonce: nonce.toString('base64'),
        ciphertext: Buffer.concat([body, cipher.getAuthTag()]).toString('base64'),
        messageId,
        sentAt
    };
}

function decryptPayload(keyHex, from, to, envelope, seenMessageIds) {
    if (envelope.version !== PROTOCOL_VERSION || envelope.algorithm !== ALGORITHM) {
        throw new Error('不支持的加密协议');
    }
    const raw = Buffer.from(envelope.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        Buffer.from(keyHex, 'hex'),
        Buffer.from(envelope.nonce, 'base64')
    );
    decipher.setAAD(additionalData(from, to, envelope.messageId, envelope.sentAt));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plaintext = Buffer.concat([
        decipher.update(raw.subarray(0, raw.length - 16)),
        decipher.final()
    ]);
    if (seenMessageIds.has(envelope.messageId)) throw new Error('检测到重复消息');
    seenMessageIds.add(envelope.messageId);
    return JSON.parse(plaintext.toString('utf8'));
}

class ScriptedPeer {
    constructor({ port, role, deviceName, platform, authToken = generateAuthToken() }) {
        this.url = `ws://127.0.0.1:${port}`;
        this.role = role;
        this.deviceName = deviceName;
        this.platform = platform;
        this.authToken = authToken;
        this.deviceId = deriveDeviceId(authToken);
        this.sharedKeys = new Map();
        this.seenMessageIds = new Set();
        this.inbox = [];
        this.waiters = [];
        this.ws = null;
        this.pairing = null;
    }

    static phone(port, options = {}) {
        return new ScriptedPeer({ port, role: 'client', deviceName: '测试手机', platform: 'ios', ...options });
    }

    static desktop(port, options = {}) {
        return new ScriptedPeer({ port, role: 'server', deviceName: '测试电脑', platform: 'macos', ...options });
    }

    async connect() {
        this.inbox = [];
        this.ws = new WebSocket(this.url);
        this.ws.on('message', (raw) => this.deliver(JSON.parse(raw.toString('utf8'))));
        this.ws.on('close', () => this.deliver({ type: '__closed' }));
        await new Promise((resolve, reject) => {
            this.ws.once('open', resolve);
            this.ws.once('error', reject);
        });
        await this.waitFor('connected');
        this.send({
            type: 'register',
            protocolVersion: PROTOCOL_VERSION,
            deviceId: this.deviceId,
            deviceName: this.deviceName,
            role: this.role,
            platform: this.platform,
            channel: 'primary',
            authToken: this.authToken
        });
        await this.waitFor('registered');
        return this;
    }

    async disconnect() {
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return;
        const closed = new Promise((resolve) => this.ws.once('close', resolve));
        this.ws.close();
        await closed;
    }

    send(message) {
        this.ws.send(JSON.stringify(message));
    }

    deliver(message) {
        const index = this.waiters.findIndex((waiter) => waiter.matches(message));
        if (index === -1) {
            this.inbox.push(message);
            return;
        }
        const [waiter] = this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
    }

    /** 等待一条满足条件的下行消息；`matcher` 可以是消息类型或判断函数。 */
    waitFor(matcher, timeoutMs = DEFAULT_TIMEOUT_MS) {
        const matches = typeof matcher === 'function' ? matcher : (message) => message.type === matcher;
        const index = this.inbox.findIndex(matches);
        if (index !== -1) return Promise.resolve(this.inbox.splice(index, 1)[0]);
        return new Promise((resolve, reject) => {
            const waiter = { matches, resolve };
            waiter.timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                const seen = this.inbox.map((message) => message.type).join(', ') || '无';
                reject(new Error(`${this.deviceName} 等待 ${matcher} 超时，已收到: ${seen}`));
            }, timeoutMs);
            this.waiters.push(waiter);
        });
    }

    // ---- 配对 ----

    /** 电脑端：注册配对码，返回 pairingSessionId。 */
    async offerPairingCode(code) {
        const keypair = generatePairingKeypair();
        this.send({ type: 'register_code', code, pairingPublicKey: keypair.publicKey });
        const registered = await this.waitFor('code_registered');
        this.pairing = { keypair, pairingSessionId: registered.pairingSessionId };
        return registered.pairingSessionId;
    }

    /** 手机端：提交配对码，收到准备消息后派生密钥并提交。 */
    async submitPairingCode(code) {
        const keypair = generatePairingKeypair();
        const messageId = crypto.randomBytes(18).toString('base64url');
        this.send({ type: 'verify_code', messageId, code, pairingPublicKey: keypair.publicKey });
        const prepare = await this.waitFor(
            (message) => message.type === 'pairing_prepare_client' || message.type === 'error'
        );
        if (prepare.type === 'error') return prepare;
        const peerId = prepare.server.deviceId;
        const key = deriveSharedKey(keypair.privateKeyHex, prepare.server.pairingPublicKey, this.deviceId, peerId);
        this.pairing = { messageId, pairingSessionId: prepare.pairingSessionId, peerId, key };
        this.send({ type: 'pairing_commit_client', messageId, pairingSessionId: prepare.pairingSessionId });
        return prepare;
    }

    /** 电脑端：处理准备消息，派生密钥并提交。 */
    async acceptPairing(timeoutMs) {
        const prepare = await this.waitFor('pairing_prepare_server', timeoutMs);
        const peerId = prepare.client.deviceId;
        const key = deriveSharedKey(
            this.pairing.keypair.privateKeyHex,
            prepare.client.pairingPublicKey,
            this.deviceId,
            peerId
        );
        this.pairing = { ...this.pairing, messageId: prepare.messageId, peerId, key };
        this.send({
            type: 'pairing_commit_server',
            messageId: prepare.messageId,
            pairingSessionId: prepare.pairingSessionId
        });
    }

    /** 两端：收到最终成功后才把密钥转为正式配对。 */
    async finishPairing(timeoutMs) {
        const committed = await this.waitFor('pairing_committed', timeoutMs);
        this.sharedKeys.set(this.pairing.peerId, this.pairing.key);
        this.pairing = null;
        return committed;
    }

    // ---- 业务消息 ----

    /** 加密并发送业务消息，返回信封 messageId。 */
    sendSecure(to, payload, overrides) {
        const envelope = encryptPayload(this.sharedKeys.get(to), this.deviceId, to, payload, overrides);
        this.send({ type: 'relay', to, data: envelope });
        return envelope.messageId;
    }

    /** 等待一条转发来的业务消息并解密，返回 { from, messageId, payload }。 */
    async receiveSecure(timeoutMs) {
        const message = await this.waitFor('relay', timeoutMs);
        const payload = decryptPayload(
            this.sharedKeys.get(message.from),
            message.from,
            this.deviceId,
            message.data,
            this.seenMessageIds
        );
        return { from: message.from, messageId: message.data.messageId, payload };
    }
}

/** 让一台手机和一台电脑完成一次完整配对。 */
async function pair(phone, desktop, code = '482913') {
    await desktop.offerPairingCode(code);
    await phone.submitPairingCode(code);
    await desktop.acceptPairing();
    await Promise.all([phone.finishPairing(), desktop.finishPairing()]);
}

module.exports = {
    ScriptedPeer,
    decryptPayload,
    deriveDeviceId,
    deriveSharedKey,
    encryptPayload,
    pair
};
