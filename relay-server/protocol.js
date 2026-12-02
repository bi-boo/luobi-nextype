'use strict';

const crypto = require('crypto');
const { CommitUncertainError } = require('./trust-store');

const PROTOCOL_VERSION = 2;
const OPEN = 1;
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_PENDING_MESSAGES = 64;
const PAIRING_TRANSACTION_TTL_MS = 30_000;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const AUTH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const PAIRING_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const PAIRING_REASON_PATTERN = /^[A-Z0-9_]{1,64}$/;
const CHANNELS = new Set(['primary', 'sync', 'control', 'query']);
const ROLES = new Set(['server', 'client']);
const CHANNEL_SUFFIXES = new Map([
    ['_sync', 'sync'],
    ['_ctrl', 'control'],
    ['_query', 'query']
]);
const DEVICE_ID_CONTEXT = 'nextype-device-v2\0';

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function derivePrincipalId(authToken) {
    if (typeof authToken !== 'string') return null;
    return sha256(`${DEVICE_ID_CONTEXT}${authToken}`).slice(0, 32);
}

function extractMessageId(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
    if (message.type === 'relay') {
        const nested = message.data?.messageId;
        return typeof nested === 'string' && MESSAGE_ID_PATTERN.test(nested) ? nested : null;
    }
    if (typeof message.messageId === 'string' && MESSAGE_ID_PATTERN.test(message.messageId)) {
        return message.messageId;
    }
    return null;
}

function timingSafeEqualHex(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    const a = Buffer.from(left, 'hex');
    const b = Buffer.from(right, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizeDeviceName(value) {
    if (typeof value !== 'string') return 'Unknown Device';
    const normalized = value.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return normalized.slice(0, 64) || 'Unknown Device';
}

function parseDeviceIdentity(deviceId, requestedChannel) {
    if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) return null;

    let principalId = deviceId;
    let inferredChannel = 'primary';
    for (const [suffix, channel] of CHANNEL_SUFFIXES) {
        if (deviceId.endsWith(suffix)) {
            principalId = deviceId.slice(0, -suffix.length);
            inferredChannel = channel;
            break;
        }
    }

    const channel = requestedChannel || inferredChannel;
    if (!DEVICE_ID_PATTERN.test(principalId) || !CHANNELS.has(channel)) return null;
    return { principalId, channel };
}

function isValidP256PublicKey(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{87}=$/.test(value)) return false;
    try {
        const decoded = Buffer.from(value, 'base64');
        if (decoded.length !== 65 || decoded[0] !== 0x04 || decoded.toString('base64') !== value) return false;
        const normalized = crypto.ECDH.convertKey(
            decoded,
            'prime256v1',
            undefined,
            undefined,
            'uncompressed'
        );
        return normalized.equals(decoded);
    } catch {
        return false;
    }
}

function isEncryptedEnvelope(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (data.version !== PROTOCOL_VERSION || data.algorithm !== 'A256GCM') return false;
    if (typeof data.nonce !== 'string' || Buffer.byteLength(data.nonce) > 32) return false;
    if (typeof data.ciphertext !== 'string' || Buffer.byteLength(data.ciphertext) > 128 * 1024) return false;
    if (typeof data.messageId !== 'string' || !MESSAGE_ID_PATTERN.test(data.messageId)) return false;
    if (!Number.isSafeInteger(data.sentAt) || data.sentAt <= 0) return false;

    try {
        const nonce = Buffer.from(data.nonce, 'base64');
        const ciphertext = Buffer.from(data.ciphertext, 'base64');
        return nonce.toString('base64') === data.nonce
            && ciphertext.toString('base64') === data.ciphertext
            && nonce.length === 12
            && ciphertext.length >= 16
            && ciphertext.length <= 96 * 1024;
    } catch {
        return false;
    }
}

class SlidingWindowLimiter {
    constructor({ limit, windowMs, now = Date.now }) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.now = now;
        this.attempts = new Map();
    }

    consume(key) {
        const now = this.now();
        const cutoff = now - this.windowMs;
        const recent = (this.attempts.get(key) || []).filter(timestamp => timestamp > cutoff);
        if (recent.length >= this.limit) {
            this.attempts.set(key, recent);
            return false;
        }
        recent.push(now);
        this.attempts.set(key, recent);
        return true;
    }

    clear(key) {
        this.attempts.delete(key);
    }

    prune() {
        const cutoff = this.now() - this.windowMs;
        for (const [key, timestamps] of this.attempts) {
            const recent = timestamps.filter(timestamp => timestamp > cutoff);
            if (recent.length === 0) this.attempts.delete(key);
            else this.attempts.set(key, recent);
        }
    }
}

class RelayProtocol {
    constructor({
        store,
        logger = console,
        now = Date.now,
        maxBufferedBytes = DEFAULT_MAX_BUFFERED_BYTES,
        onFatal = () => undefined
    }) {
        if (!store) throw new TypeError('RelayProtocol requires a store');
        if (typeof onFatal !== 'function') throw new TypeError('onFatal must be a function');
        this.store = store;
        this.logger = logger;
        this.now = now;
        this.maxBufferedBytes = maxBufferedBytes;
        this.onFatal = onFatal;
        this.fatalError = null;
        this.sessions = new WeakMap();
        this.allSessions = new Set();
        this.sessionsByKey = new Map();
        this.pairingCodes = new Map();
        this.pendingPairings = new Map();
        this.registrationQueues = new Map();
        this.devicePairingLimiter = new SlidingWindowLimiter({ limit: 5, windowMs: 5 * 60_000, now });
        this.ipPairingLimiter = new SlidingWindowLimiter({ limit: 20, windowMs: 5 * 60_000, now });
    }

    attach(wss) {
        wss.on('connection', (ws, request) => this.handleConnection(ws, request));
    }

    handleConnection(ws, request = {}) {
        if (this.fatalError) {
            ws.close(1011, 'Relay is restarting');
            return;
        }
        const remoteAddress = request.socket?.remoteAddress || 'unknown';
        const session = {
            ws,
            remoteAddress,
            principalId: null,
            channel: null,
            role: null,
            deviceName: null,
            lastHeartbeat: this.now(),
            invalidated: false,
            activeMessageId: null,
            pendingMessages: 0,
            messageQueue: Promise.resolve()
        };
        this.sessions.set(ws, session);
        this.allSessions.add(session);
        this.send(ws, { type: 'connected', protocolVersion: PROTOCOL_VERSION });

        ws.on('message', data => {
            if (session.invalidated) return;
            if (session.pendingMessages >= MAX_PENDING_MESSAGES) {
                session.invalidated = true;
                this.sendError(ws, 'MESSAGE_QUEUE_FULL', '消息速率过快，请重连后重试');
                this.removeSession(session, false);
                ws.close(1013, 'Message queue limit exceeded');
                return;
            }
            session.pendingMessages += 1;
            const next = session.messageQueue.then(() => this.handleRawMessage(session, data));
            session.messageQueue = next.catch(error => {
                this.logger.error('处理 WebSocket 消息失败', error);
                this.sendError(ws, 'INTERNAL_ERROR', '消息处理失败');
            }).finally(() => {
                session.pendingMessages -= 1;
            });
        });
        ws.on('close', () => this.removeSession(session));
        ws.on('error', error => this.logger.warn('WebSocket 连接错误', error.message));
    }

    async handleRawMessage(session, rawData) {
        let message;
        try {
            const text = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData);
            if (Buffer.byteLength(text, 'utf8') > 128 * 1024) {
                this.sendError(session.ws, 'PAYLOAD_TOO_LARGE', '消息过大');
                session.ws.close(1009, 'Message too large');
                return;
            }
            message = JSON.parse(text);
        } catch {
            this.sendError(session.ws, 'INVALID_JSON', '消息格式无效');
            return;
        }

        if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
            this.sendError(session.ws, 'INVALID_MESSAGE', '消息格式无效');
            return;
        }
        if (session.invalidated) return;

        session.activeMessageId = extractMessageId(message);
        try {
            if (message.type === 'register') {
                await this.register(session, message);
                return;
            }
            if (!session.principalId) {
                this.sendError(session.ws, 'AUTH_REQUIRED', '请先完成设备注册');
                return;
            }

            switch (message.type) {
                case 'heartbeat':
                    this.heartbeat(session, message);
                    break;
                case 'discover':
                    await this.discover(session);
                    break;
                case 'relay':
                    await this.relay(session, message);
                    break;
                case 'register_code':
                    await this.registerCode(session, message);
                    break;
                case 'verify_code':
                    await this.verifyCode(session, message);
                    break;
                case 'pairing_commit_server':
                    await this.commitPairing(session, message, 'server');
                    break;
                case 'pairing_commit_client':
                    await this.commitPairing(session, message, 'client');
                    break;
                case 'pairing_abort':
                    this.abortPairing(session, message);
                    break;
                case 'unpair_device':
                    await this.unpair(session, message);
                    break;
                case 'sync_trust_list':
                    await this.syncTrustList(session);
                    break;
                case 'set_device_alias':
                    await this.setDeviceAlias(session, message);
                    break;
                case 'check_online_status':
                    await this.checkOnlineStatus(session, message);
                    break;
                default:
                    this.sendError(session.ws, 'UNKNOWN_MESSAGE', '不支持的消息类型');
            }
        } catch (error) {
            if (error instanceof CommitUncertainError || error?.commitUncertain === true) {
                this.enterFatalState(error);
                return;
            }
            this.logger.error('处理 WebSocket 消息失败', error);
            this.sendError(session.ws, 'INTERNAL_ERROR', '消息处理失败');
        } finally {
            session.activeMessageId = null;
        }
    }

    async register(session, message) {
        if (session.principalId) {
            this.sendError(session.ws, 'ALREADY_REGISTERED', '连接已注册');
            return;
        }
        if (message.protocolVersion !== PROTOCOL_VERSION) {
            this.sendError(session.ws, 'UPGRADE_REQUIRED', '客户端版本过旧，请升级后重试');
            session.ws.close(1008, 'Protocol v2 required');
            return;
        }
        const identity = parseDeviceIdentity(message.deviceId, message.channel);
        const authToken = message.authToken || '';
        if (
            !identity
            || !ROLES.has(message.role)
            || !AUTH_TOKEN_PATTERN.test(authToken)
            || identity.principalId !== derivePrincipalId(authToken)
        ) {
            this.sendError(session.ws, 'INVALID_REGISTRATION', '设备注册信息无效');
            session.ws.close(1008, 'Invalid registration');
            return;
        }

        const authTokenHash = sha256(authToken);
        const result = await this.withRegistrationLock(identity.principalId, async () => {
            const existing = this.store.getDevice(identity.principalId);
            if (existing?.authTokenHash && !timingSafeEqualHex(existing.authTokenHash, authTokenHash)) {
                return { authenticated: false };
            }
            if (existing?.role && existing.role !== message.role) {
                return { authenticated: false };
            }
            await this.store.updateDevice(identity.principalId, {
                name: normalizeDeviceName(message.deviceName),
                role: message.role,
                platform: typeof message.platform === 'string' ? message.platform.slice(0, 32) : 'unknown',
                authTokenHash
            });
            return { authenticated: true };
        });

        if (!result.authenticated) {
            this.sendError(session.ws, 'AUTH_FAILED', '设备认证失败');
            session.ws.close(1008, 'Authentication failed');
            return;
        }
        if (session.invalidated) return;

        Object.assign(session, {
            principalId: identity.principalId,
            channel: identity.channel,
            role: message.role,
            deviceName: normalizeDeviceName(message.deviceName),
            lastHeartbeat: this.now()
        });

        const sessionKey = this.sessionKey(session.principalId, session.channel);
        const previous = this.sessionsByKey.get(sessionKey);
        this.sessionsByKey.set(sessionKey, session);
        if (previous && previous.ws !== session.ws) {
            this.sendError(previous.ws, 'SESSION_REPLACED', '设备已在新连接登录');
            previous.invalidated = true;
            this.removeSession(previous, false);
            previous.ws.close(1008, 'Session replaced');
        }

        this.send(session.ws, {
            type: 'registered',
            protocolVersion: PROTOCOL_VERSION,
            deviceId: session.principalId,
            channel: session.channel,
            role: session.role
        });

        if (session.channel === 'primary') await this.notifyOnline(session);
    }

    async discover(session) {
        if (session.role !== 'client') {
            this.sendError(session.ws, 'FORBIDDEN', '仅移动端可查询电脑');
            return;
        }
        const trusted = this.store.getTrustedDevices(session.principalId);
        const servers = trusted
            .filter(device => device.role === 'server')
            .map(device => {
                const target = this.getPrimarySession(device.id);
                if (!target) return null;
                return {
                    deviceId: device.id,
                    deviceName: target.deviceName,
                    online: true,
                    idleTime: target.idleTime ?? 999999
                };
            })
            .filter(Boolean);
        this.send(session.ws, { type: 'server_list', servers });
    }

    async relay(session, message) {
        if (session.channel !== 'primary') {
            this.sendError(session.ws, 'FORBIDDEN', '当前连接通道不可转发业务消息');
            return;
        }
        const targetIdentity = parseDeviceIdentity(message.to);
        const targetId = targetIdentity?.principalId;
        if (!targetId || targetId === session.principalId) {
            this.sendError(session.ws, 'INVALID_TARGET', '目标设备无效');
            return;
        }
        if (!this.store.isPaired(session.principalId, targetId)) {
            this.sendError(session.ws, 'NOT_PAIRED', '目标设备未配对');
            return;
        }
        if (!isEncryptedEnvelope(message.data)) {
            this.sendError(session.ws, 'ENCRYPTION_REQUIRED', '仅接受协议 v2 加密消息');
            return;
        }
        const target = this.getPrimarySession(targetId);
        if (!target) {
            this.sendError(session.ws, 'TARGET_OFFLINE', '目标设备离线');
            return;
        }
        if (!this.send(target.ws, { type: 'relay', from: session.principalId, data: message.data })) {
            this.sendError(session.ws, 'DELIVERY_FAILED', '目标设备暂时无法接收');
            return;
        }
        this.send(session.ws, {
            type: 'relay_accepted',
            messageId: message.data.messageId
        });
    }

    heartbeat(session, message) {
        session.lastHeartbeat = this.now();
        if (Number.isFinite(message.idleTime) && message.idleTime >= 0) {
            session.idleTime = Math.min(message.idleTime, 31_536_000);
        }
        this.send(session.ws, { type: 'heartbeat_ack' });
    }

    async registerCode(session, message) {
        if (session.role !== 'server' || session.channel !== 'primary') {
            this.sendError(session.ws, 'FORBIDDEN', '当前设备不可注册配对码');
            return;
        }
        if (typeof message.code !== 'string' || !/^\d{6}$/.test(message.code) || !isValidP256PublicKey(message.pairingPublicKey)) {
            this.sendError(session.ws, 'INVALID_PAIRING_REQUEST', '配对信息无效');
            return;
        }
        const existing = this.pairingCodes.get(message.code);
        if (existing && existing.expiresAt > this.now() && existing.principalId !== session.principalId) {
            this.send(session.ws, { type: 'code_conflict', code: message.code });
            return;
        }
        for (const [code, record] of this.pairingCodes) {
            if (record.principalId === session.principalId) this.pairingCodes.delete(code);
        }
        const pairingSessionId = crypto.randomBytes(24).toString('base64url');
        this.pairingCodes.set(message.code, {
            principalId: session.principalId,
            publicKey: message.pairingPublicKey,
            pairingSessionId,
            session,
            expiresAt: this.now() + 60_000
        });
        this.send(session.ws, {
            type: 'code_registered',
            code: message.code,
            pairingSessionId
        });
    }

    async verifyCode(session, message) {
        if (session.role !== 'client' || session.channel !== 'primary') {
            this.sendError(session.ws, 'FORBIDDEN', '当前设备不可发起配对');
            return;
        }
        const deviceAllowed = this.devicePairingLimiter.consume(session.principalId);
        const ipAllowed = this.ipPairingLimiter.consume(session.remoteAddress);
        if (!deviceAllowed || !ipAllowed) {
            this.sendError(session.ws, 'RATE_LIMITED', '尝试次数过多，请稍后再试');
            return;
        }
        if (
            typeof message.messageId !== 'string'
            || !MESSAGE_ID_PATTERN.test(message.messageId)
        ) {
            this.sendError(session.ws, 'INVALID_PAIRING_REQUEST', '配对请求缺少有效的消息标识');
            return;
        }
        if (typeof message.code !== 'string' || !/^\d{6}$/.test(message.code) || !isValidP256PublicKey(message.pairingPublicKey)) {
            this.sendError(session.ws, 'PAIRING_FAILED', '配对码无效或已过期');
            return;
        }
        const record = this.pairingCodes.get(message.code);
        if (!record || record.expiresAt <= this.now()) {
            if (record) this.pairingCodes.delete(message.code);
            // 仍在 1.x 的电脑端连的是旧中继，它的配对码在这里查不到，所以提示里带上升级指引。
            this.sendError(session.ws, 'PAIRING_FAILED', '配对码无效或已过期。请确认电脑端已升级到 2.0 或更高版本');
            return;
        }
        const target = this.getPrimarySession(record.principalId);
        if (!target || target !== record.session || target.role !== 'server') {
            this.pairingCodes.delete(message.code);
            this.sendError(session.ws, 'PAIRING_FAILED', '目标设备已离线');
            return;
        }

        if (this.store.isPaired(session.principalId, record.principalId)) {
            this.sendError(session.ws, 'ALREADY_PAIRED', '设备已配对，请先解除配对再重试');
            return;
        }
        if (this.hasPendingPairingFor(session.principalId, record.principalId)) {
            this.sendError(session.ws, 'PAIRING_IN_PROGRESS', '设备已有正在进行的配对');
            return;
        }

        // 有效配对码在创建事务时原子消费；后续任何失败都必须重新生成配对码。
        this.pairingCodes.delete(message.code);
        const transaction = {
            pairingSessionId: record.pairingSessionId,
            messageId: message.messageId,
            clientSession: session,
            serverSession: target,
            clientId: session.principalId,
            clientName: session.deviceName,
            clientPublicKey: message.pairingPublicKey,
            serverId: record.principalId,
            serverName: target.deviceName,
            serverPublicKey: record.publicKey,
            clientCommitted: false,
            serverCommitted: false,
            status: 'pending',
            abortNotified: false,
            cancelReasonCode: null,
            cancelMessage: null,
            cancelNotify: true,
            expiresAt: this.now() + PAIRING_TRANSACTION_TTL_MS,
            timeout: null
        };
        this.pendingPairings.set(transaction.pairingSessionId, transaction);
        transaction.timeout = setTimeout(() => {
            const current = this.pendingPairings.get(transaction.pairingSessionId);
            if (
                current === transaction
                && (current.status === 'pending' || current.status === 'committing')
            ) {
                this.cancelPairingTransaction(
                    current,
                    'PAIRING_TIMEOUT',
                    '配对准备超时，请重试'
                );
            }
        }, PAIRING_TRANSACTION_TTL_MS);
        transaction.timeout.unref?.();

        const serverPrepared = this.send(target.ws, this.serverPairingPrepare(transaction));
        const clientPrepared = this.send(session.ws, this.clientPairingPrepare(transaction));
        if (!serverPrepared || !clientPrepared) {
            this.cancelPairingTransaction(
                transaction,
                'PREPARE_DELIVERY_FAILED',
                '配对准备消息发送失败，请重试'
            );
        }
    }

    hasPendingPairingFor(clientId, serverId) {
        for (const transaction of this.pendingPairings.values()) {
            if (transaction.status === 'committed' || transaction.status === 'aborted') continue;
            if (
                transaction.clientId === clientId
                || transaction.clientId === serverId
                || transaction.serverId === clientId
                || transaction.serverId === serverId
            ) return true;
        }
        return false;
    }

    clientPairingPrepare(transaction) {
        return {
            type: 'pairing_prepare_client',
            protocolVersion: PROTOCOL_VERSION,
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId,
            expiresAt: transaction.expiresAt,
            server: {
                deviceId: transaction.serverId,
                deviceName: transaction.serverName,
                role: 'server',
                pairingPublicKey: transaction.serverPublicKey
            }
        };
    }

    serverPairingPrepare(transaction) {
        return {
            type: 'pairing_prepare_server',
            protocolVersion: PROTOCOL_VERSION,
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId,
            expiresAt: transaction.expiresAt,
            serverPairingPublicKey: transaction.serverPublicKey,
            client: {
                deviceId: transaction.clientId,
                deviceName: transaction.clientName,
                role: 'client',
                pairingPublicKey: transaction.clientPublicKey
            }
        };
    }

    clientPairingCommitted(transaction) {
        return {
            ...this.clientPairingPrepare(transaction),
            type: 'pairing_committed'
        };
    }

    serverPairingCommitted(transaction) {
        return {
            ...this.serverPairingPrepare(transaction),
            type: 'pairing_committed'
        };
    }

    pairingSessionsAreCurrent(transaction) {
        return !transaction.clientSession.invalidated
            && !transaction.serverSession.invalidated
            && transaction.clientSession.role === 'client'
            && transaction.serverSession.role === 'server'
            && transaction.clientSession.channel === 'primary'
            && transaction.serverSession.channel === 'primary'
            && this.getPrimarySession(transaction.clientId) === transaction.clientSession
            && this.getPrimarySession(transaction.serverId) === transaction.serverSession;
    }

    validatePairingControlMessage(session, message, expectedSide) {
        if (
            typeof message.messageId !== 'string'
            || !MESSAGE_ID_PATTERN.test(message.messageId)
            || typeof message.pairingSessionId !== 'string'
            || !PAIRING_SESSION_ID_PATTERN.test(message.pairingSessionId)
        ) {
            this.sendError(session.ws, 'INVALID_PAIRING_REQUEST', '配对事务标识无效');
            return null;
        }
        const transaction = this.pendingPairings.get(message.pairingSessionId);
        const expectedSession = expectedSide === 'server'
            ? transaction?.serverSession
            : transaction?.clientSession;
        if (
            !transaction
            || transaction.messageId !== message.messageId
            || expectedSession !== session
            || session.role !== expectedSide
            || session.channel !== 'primary'
            || this.getPrimarySession(session.principalId) !== session
        ) {
            this.sendError(session.ws, 'PAIRING_TRANSACTION_INVALID', '配对事务不存在或已失效');
            return null;
        }
        return transaction;
    }

    async commitPairing(session, message, side) {
        const transaction = this.validatePairingControlMessage(session, message, side);
        if (!transaction) return;
        if (transaction.status !== 'pending') {
            this.sendError(session.ws, 'PAIRING_COMMIT_REPLAYED', '配对提交已处理');
            return;
        }
        if (transaction.expiresAt <= this.now()) {
            this.cancelPairingTransaction(transaction, 'PAIRING_TIMEOUT', '配对准备超时，请重试');
            return;
        }

        const committedField = side === 'server' ? 'serverCommitted' : 'clientCommitted';
        if (transaction[committedField]) {
            this.sendError(session.ws, 'PAIRING_COMMIT_REPLAYED', '配对提交已处理');
            return;
        }
        transaction[committedField] = true;
        if (!transaction.serverCommitted || !transaction.clientCommitted) return;

        transaction.status = 'committing';
        await this.finalizePairingTransaction(transaction);
    }

    async finalizePairingTransaction(transaction) {
        if (!this.pairingSessionsAreCurrent(transaction)) {
            this.cancelPairingTransaction(transaction, 'PAIRING_SESSION_LOST', '配对连接已失效，请重试');
            this.notifyDeferredPairingAbort(transaction);
            this.finishCancelledPairing(transaction);
            return;
        }

        let addResult;
        try {
            addResult = await this.store.addPairing(transaction.clientId, transaction.serverId);
        } catch (error) {
            if (error instanceof CommitUncertainError || error?.commitUncertain === true) {
                this.logger.error('配对关系持久性无法确认，中继进入 fail-stop', error);
                this.enterFatalState(error);
                return;
            }
            this.logger.error('持久化配对关系失败', error);
            let relationshipExists = false;
            try {
                relationshipExists = this.store.isPaired(
                    transaction.clientId,
                    transaction.serverId
                );
            } catch (stateError) {
                this.logger.error('持久化失败后无法核对配对关系', stateError);
            }
            if (!relationshipExists) {
                this.cancelPairingTransaction(
                    transaction,
                    'PAIRING_STORE_FAILED',
                    '无法保存配对关系，请重试'
                );
                this.notifyDeferredPairingAbort(transaction);
                this.finishCancelledPairing(transaction);
                return;
            }

            // 写入在 rename 后报错时，信任库回读可能已确认关系存在。
            // 将其按已提交继续，不向端上误发 abort。
            this.logger.warn('配对写入报错，但权威信任库已确认提交');
            addResult = { created: false, reconciled: true };
        }

        if (transaction.status === 'cancelling' || !this.pairingSessionsAreCurrent(transaction)) {
            if (transaction.status !== 'cancelling') {
                this.cancelPairingTransaction(
                    transaction,
                    'PAIRING_SESSION_LOST',
                    '配对连接已断开，请重试'
                );
            }
            let rolledBack = !this.store.isPaired(transaction.clientId, transaction.serverId);
            if (!rolledBack && addResult) {
                try {
                    const removed = await this.store.removePairing(
                        transaction.clientId,
                        transaction.serverId,
                        'relay-server'
                    );
                    rolledBack = removed || !this.store.isPaired(transaction.clientId, transaction.serverId);
                } catch (error) {
                    this.logger.error('回滚中断的配对关系失败', error);
                    // 写入实现可能在数据已持久化后才报错，以当前信任库状态判断
                    // 回滚是否实际完成，避免关系已删除却向端上误发 final。
                    rolledBack = !this.store.isPaired(
                        transaction.clientId,
                        transaction.serverId
                    );
                }
            }
            if (rolledBack) {
                this.notifyDeferredPairingAbort(transaction);
                this.finishCancelledPairing(transaction);
                return;
            }

            // 回滚失败时不能再告知端上「已取消」：服务端信任关系已经存在，
            // 按已提交处理，在线端收 final，断线端重连后由 trust_list 收敛。
            this.logger.error('配对回滚失败，将已持久化关系视为已提交');
            this.completeCommittedPairing(transaction);
            return;
        }

        // 持久化成功是不可逆提交点。此后即使 final 某一端发送失败，
        // 也保留信任关系，由该端重连后通过 trust_list 确认 provisional 状态。
        this.completeCommittedPairing(transaction);
    }

    completeCommittedPairing(transaction) {
        transaction.status = 'committed';
        this.pendingPairings.delete(transaction.pairingSessionId);
        this.clearPairingTimeout(transaction);
        this.devicePairingLimiter.clear(transaction.clientId);
        const clientSent = this.send(
            transaction.clientSession.ws,
            this.clientPairingCommitted(transaction)
        );
        const serverSent = this.send(
            transaction.serverSession.ws,
            this.serverPairingCommitted(transaction)
        );
        if (!clientSent || !serverSent) {
            this.logger.warn('配对已持久化，但 final 确认未能同时送达双方');
        }
        // 同一 WebSocket 上保证 final 先于 online，让端上先确认 provisional。
        // 双方在配对前已注册，当时因尚未互信不会收到对端上线通知。
        this.send(transaction.serverSession.ws, {
            type: 'client_online',
            clientId: transaction.clientId,
            deviceName: transaction.clientName
        });
        this.send(transaction.clientSession.ws, {
            type: 'server_online',
            serverId: transaction.serverId,
            serverName: transaction.serverName
        });
    }

    abortPairing(session, message) {
        const side = session.role === 'server' ? 'server' : 'client';
        const transaction = this.validatePairingControlMessage(session, message, side);
        if (!transaction) return;
        const reasonCode = typeof message.reasonCode === 'string'
            && PAIRING_REASON_PATTERN.test(message.reasonCode)
            ? message.reasonCode
            : 'CLIENT_ABORTED';
        this.cancelPairingTransaction(transaction, reasonCode, '配对已取消');
    }

    cancelPairingTransaction(transaction, reasonCode, message, notify = true) {
        if (
            !transaction
            || this.fatalError
            || transaction.status === 'fatal'
            || transaction.status === 'committed'
            || transaction.status === 'aborted'
        ) return;
        this.clearPairingTimeout(transaction);
        if (transaction.status === 'committing') {
            transaction.status = 'cancelling';
            transaction.cancelReasonCode = reasonCode;
            transaction.cancelMessage = message;
            transaction.cancelNotify = notify;
            return;
        } else if (transaction.status === 'cancelling') {
            transaction.cancelNotify = transaction.cancelNotify || notify;
            return;
        } else if (transaction.status !== 'cancelling') {
            transaction.status = 'aborted';
            this.pendingPairings.delete(transaction.pairingSessionId);
        }
        if (notify) this.notifyPairingAborted(transaction, reasonCode, message);
    }

    notifyDeferredPairingAbort(transaction) {
        if (!transaction.cancelNotify) return;
        this.notifyPairingAborted(
            transaction,
            transaction.cancelReasonCode || 'PAIRING_FAILED',
            transaction.cancelMessage || '配对失败，请重试'
        );
    }

    finishCancelledPairing(transaction) {
        transaction.status = 'aborted';
        this.pendingPairings.delete(transaction.pairingSessionId);
        this.clearPairingTimeout(transaction);
    }

    notifyPairingAborted(transaction, reasonCode, message) {
        if (transaction.abortNotified) return;
        transaction.abortNotified = true;
        const payload = {
            type: 'pairing_aborted',
            protocolVersion: PROTOCOL_VERSION,
            messageId: transaction.messageId,
            pairingSessionId: transaction.pairingSessionId,
            code: 'PAIRING_ABORTED',
            reasonCode,
            message
        };
        this.send(transaction.clientSession.ws, payload);
        this.send(transaction.serverSession.ws, payload);
    }

    clearPairingTimeout(transaction) {
        if (!transaction.timeout) return;
        clearTimeout(transaction.timeout);
        transaction.timeout = null;
    }

    async unpair(session, message) {
        const target = parseDeviceIdentity(message.targetDeviceId)?.principalId;
        if (!target || !this.store.isPaired(session.principalId, target)) {
            this.sendError(session.ws, 'NOT_PAIRED', '目标设备未配对');
            return;
        }
        const removed = await this.store.removePairing(session.principalId, target, session.principalId);
        if (!removed) {
            this.sendError(session.ws, 'NOT_PAIRED', '目标设备未配对');
            return;
        }
        this.sendToAllChannels(target, {
            type: 'device_unpaired',
            from: session.principalId,
            deviceName: session.deviceName
        });
        this.send(session.ws, { type: 'unpair_success', targetDeviceId: target });
    }

    async syncTrustList(session) {
        const devices = this.store.getTrustedDevices(session.principalId);
        const pendingPairings = [];
        for (const transaction of this.pendingPairings.values()) {
            let peerDeviceId;
            if (transaction.clientId === session.principalId) {
                peerDeviceId = transaction.serverId;
            } else if (transaction.serverId === session.principalId) {
                peerDeviceId = transaction.clientId;
            } else {
                continue;
            }
            if (!['pending', 'committing', 'cancelling'].includes(transaction.status)) continue;
            pendingPairings.push({
                messageId: transaction.messageId,
                pairingSessionId: transaction.pairingSessionId,
                peerDeviceId,
                status: transaction.status,
                expiresAt: transaction.expiresAt
            });
        }
        this.send(session.ws, { type: 'trust_list', devices, pendingPairings });
    }

    async setDeviceAlias(session, message) {
        const target = parseDeviceIdentity(message.targetDeviceId)?.principalId;
        if (!target || !this.store.isPaired(session.principalId, target)) {
            this.sendError(session.ws, 'NOT_PAIRED', '目标设备未配对');
            return;
        }
        const alias = typeof message.alias === 'string' ? message.alias.normalize('NFKC').trim().slice(0, 64) : '';
        await this.store.setAlias(session.principalId, target, alias);
        this.send(session.ws, { type: 'alias_updated', targetDeviceId: target });
    }

    async checkOnlineStatus(session, message) {
        const trustedIds = new Set(this.store.getTrustedDevices(session.principalId).map(device => device.id));
        const requested = Array.isArray(message.deviceIds) ? message.deviceIds.slice(0, 100) : [];
        const devices = requested
            .map(id => parseDeviceIdentity(id)?.principalId)
            .filter(id => id && trustedIds.has(id))
            .map(id => ({ deviceId: id, online: Boolean(this.getPrimarySession(id)) }));
        this.send(session.ws, { type: 'online_status_result', devices });
    }

    async notifyOnline(session) {
        const trusted = this.store.getTrustedDevices(session.principalId);
        for (const device of trusted) {
            const target = this.getPrimarySession(device.id);
            if (!target) continue;
            if (session.role === 'client' && target.role === 'server') {
                this.send(target.ws, {
                    type: 'client_online',
                    clientId: session.principalId,
                    deviceName: session.deviceName
                });
            } else if (session.role === 'server' && target.role === 'client') {
                this.send(target.ws, {
                    type: 'server_online',
                    serverId: session.principalId,
                    serverName: session.deviceName
                });
                this.send(session.ws, {
                    type: 'client_online',
                    clientId: target.principalId,
                    deviceName: target.deviceName
                });
            }
        }
    }

    removeSession(session, notifyPeers = true, notifyPairings = true) {
        session.invalidated = true;
        this.allSessions.delete(session);
        for (const [code, record] of this.pairingCodes) {
            if (record.session === session) this.pairingCodes.delete(code);
        }
        for (const transaction of [...this.pendingPairings.values()]) {
            if (
                transaction.clientSession === session
                || transaction.serverSession === session
            ) {
                this.cancelPairingTransaction(
                    transaction,
                    'PAIRING_SESSION_LOST',
                    '配对连接已断开，请重试',
                    notifyPairings
                );
            }
        }
        if (!session.principalId) return;
        const key = this.sessionKey(session.principalId, session.channel);
        if (this.sessionsByKey.get(key) !== session) return;
        this.sessionsByKey.delete(key);
        if (!notifyPeers || session.channel !== 'primary') return;

        const trusted = this.store.getTrustedDevices(session.principalId);
        for (const device of trusted) {
            const target = this.getPrimarySession(device.id);
            if (!target) continue;
            this.send(target.ws, session.role === 'server'
                ? { type: 'server_offline', serverId: session.principalId }
                : { type: 'client_offline', clientId: session.principalId });
        }
    }

    closeStaleSessions(timeoutMs) {
        if (this.fatalError) return;
        const cutoff = this.now() - timeoutMs;
        for (const session of this.allSessions) {
            if (session.lastHeartbeat < cutoff) session.ws.close(1000, 'Heartbeat timeout');
        }
    }

    async closeAllSessions() {
        const sessions = [...this.allSessions];
        for (const session of sessions) {
            this.removeSession(session, false, false);
            if (typeof session.ws.terminate === 'function') session.ws.terminate();
            else session.ws.close(1001, 'Server shutting down');
        }
        await Promise.allSettled(sessions.map(session => session.messageQueue));
    }

    prune() {
        if (this.fatalError) return;
        const now = this.now();
        for (const [code, record] of this.pairingCodes) {
            if (record.expiresAt <= now) this.pairingCodes.delete(code);
        }
        for (const transaction of [...this.pendingPairings.values()]) {
            if (
                (transaction.status === 'pending' || transaction.status === 'committing')
                && transaction.expiresAt <= now
            ) {
                this.cancelPairingTransaction(
                    transaction,
                    'PAIRING_TIMEOUT',
                    '配对准备超时，请重试'
                );
            }
        }
        this.devicePairingLimiter.prune();
        this.ipPairingLimiter.prune();
    }

    getPrimarySession(principalId) {
        const session = this.sessionsByKey.get(this.sessionKey(principalId, 'primary'));
        return session && session.ws.readyState === OPEN ? session : null;
    }

    sendToAllChannels(principalId, message) {
        for (const channel of CHANNELS) {
            const session = this.sessionsByKey.get(this.sessionKey(principalId, channel));
            if (session) this.send(session.ws, message);
        }
    }

    canSend(ws) {
        return ws.readyState === OPEN && (ws.bufferedAmount || 0) <= this.maxBufferedBytes;
    }

    send(ws, message) {
        if (ws.readyState !== OPEN) return false;
        if ((ws.bufferedAmount || 0) > this.maxBufferedBytes) {
            ws.close(1013, 'Backpressure limit exceeded');
            return false;
        }
        try {
            ws.send(JSON.stringify(message));
            return true;
        } catch (error) {
            this.logger.warn('WebSocket 发送失败', error.message);
            return false;
        }
    }

    sendError(ws, code, message, messageId = this.sessions.get(ws)?.activeMessageId) {
        this.send(ws, {
            type: 'error',
            code,
            message,
            ...(messageId ? { messageId } : {})
        });
    }

    sessionKey(principalId, channel) {
        return `${principalId}\u0000${channel}`;
    }

    enterFatalState(error) {
        if (this.fatalError) return;
        this.fatalError = error;
        for (const transaction of this.pendingPairings.values()) {
            this.clearPairingTimeout(transaction);
            transaction.status = 'fatal';
        }
        try {
            const callbackResult = this.onFatal(error);
            if (callbackResult && typeof callbackResult.catch === 'function') {
                callbackResult.catch(callbackError => {
                    this.logger.error('fatal 回调执行失败', callbackError);
                });
            }
        } catch (callbackError) {
            this.logger.error('fatal 回调执行失败', callbackError);
        }
    }

    async withRegistrationLock(principalId, operation) {
        const previous = this.registrationQueues.get(principalId) || Promise.resolve();
        const current = previous.catch(() => undefined).then(operation);
        this.registrationQueues.set(principalId, current);
        try {
            return await current;
        } finally {
            if (this.registrationQueues.get(principalId) === current) this.registrationQueues.delete(principalId);
        }
    }
}

module.exports = {
    AUTH_TOKEN_PATTERN,
    MAX_PENDING_MESSAGES,
    PAIRING_TRANSACTION_TTL_MS,
    PROTOCOL_VERSION,
    RelayProtocol,
    SlidingWindowLimiter,
    derivePrincipalId,
    extractMessageId,
    isEncryptedEnvelope,
    isValidP256PublicKey,
    normalizeDeviceName,
    parseDeviceIdentity,
    sha256,
    timingSafeEqualHex
};
