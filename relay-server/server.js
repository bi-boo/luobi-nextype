'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const WebSocket = require('ws');

const { RelayProtocol } = require('./protocol');
const { TrustStore } = require('./trust-store');

const DEFAULT_PORT = 8444;
const HEARTBEAT_INTERVAL_MS = 30_000;
const SESSION_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS * 4;
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_CONNECTIONS_PER_IP = 20;
const MAX_PAYLOAD_BYTES = 128 * 1024;
const V2_DATA_FILENAME = 'trust_relationships_v2.json';
const V2_BACKUP_DIRECTORY = 'backups-v2';
const MIN_NODE_MAJOR = 22;

function nodeMajor(version = process.versions.node) {
    const major = Number(String(version).split('.')[0]);
    if (!Number.isSafeInteger(major) || major < 0) {
        throw new Error(`无法识别 Node.js 版本: ${version}`);
    }
    return major;
}

function assertSupportedNodeVersion(version = process.versions.node) {
    const major = nodeMajor(version);
    if (major < MIN_NODE_MAJOR) {
        throw new Error(`Nextype 中继服务需要 Node.js >=${MIN_NODE_MAJOR}.0.0，当前为 ${version}`);
    }
    return { nodeVersion: String(version), nodeMajor: major };
}

function createLogger(base = console) {
    return {
        info(message, ...args) { base.info(message, ...args); },
        warn(message, ...args) { base.warn(message, ...args); },
        error(message, error) {
            const detail = error instanceof Error ? error.stack || error.message : error;
            base.error(message, detail || '');
        }
    };
}

function loadTlsOptions(options = {}) {
    const certPath = options.certPath || process.env.SSL_CERT_PATH || path.join(__dirname, 'ssl', 'fullchain.pem');
    const keyPath = options.keyPath || process.env.SSL_KEY_PATH || path.join(__dirname, 'ssl', 'privkey.pem');
    return {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
        minVersion: 'TLSv1.2'
    };
}

function parseAllowedOrigins(value = process.env.ALLOWED_ORIGINS || 'https://yuanfengai.cn,https://www.yuanfengai.cn') {
    return new Set(value.split(',').map(item => item.trim()).filter(Boolean));
}

function resolveStorePaths(options = {}) {
    const environment = options.environment || process.env;
    const runtimeDirectory = path.resolve(options.runtimeDirectory || __dirname);
    return {
        dataFile: path.resolve(
            options.dataFile
            || environment.NEXTYPE_RELAY_DATA_FILE
            || path.join(runtimeDirectory, V2_DATA_FILENAME)
        ),
        backupDir: path.resolve(
            options.backupDir
            || environment.NEXTYPE_RELAY_BACKUP_DIR
            || path.join(runtimeDirectory, V2_BACKUP_DIRECTORY)
        )
    };
}

async function createApplication(options = {}) {
    const logger = options.logger || createLogger();
    const onFatal = options.onFatal || (() => undefined);
    if (typeof onFatal !== 'function') throw new TypeError('onFatal must be a function');
    const { dataFile, backupDir } = resolveStorePaths(options);
    const store = options.store || new TrustStore({
        dataFile,
        backupDir,
        corruptionPolicy: process.env.DB_CORRUPTION_POLICY === 'fail-fast' ? 'fail-fast' : 'recover',
        maxBackups: 7
    });
    await store.init();

    let ready = false;
    let fatalError = null;
    const requestHandler = (request, response) => {
        if (request.method === 'GET' && request.url === '/healthz') {
            const status = ready ? 200 : 503;
            response.writeHead(status, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff'
            });
            response.end(JSON.stringify({
                status: ready ? 'ok' : fatalError ? 'fatal' : 'starting',
                protocolVersion: 2,
                nodeVersion: process.versions.node,
                nodeMajor: nodeMajor()
            }));
            return;
        }
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Not Found');
    };

    const allowInsecure = options.allowInsecure === true || process.env.ALLOW_INSECURE_WS === 'true';
    if (allowInsecure && process.env.NODE_ENV === 'production') {
        throw new Error('生产环境禁止 ALLOW_INSECURE_WS');
    }
    const server = allowInsecure
        ? http.createServer(requestHandler)
        : https.createServer(options.tlsOptions || loadTlsOptions(options), requestHandler);

    const wss = new WebSocket.Server({
        noServer: true,
        clientTracking: false,
        maxPayload: MAX_PAYLOAD_BYTES,
        perMessageDeflate: false
    });
    let fatalSessionClosePromise = Promise.resolve();
    const handleFatal = (error) => {
        if (fatalError) return;
        fatalError = error;
        ready = false;
        logger.error('中继持久性无法确认，服务已进入 fail-stop', error);
        fatalSessionClosePromise = protocol.closeAllSessions().catch(closeError => {
            logger.error('fail-stop 关闭会话失败', closeError);
        });
        try {
            const callbackResult = onFatal(error);
            if (callbackResult && typeof callbackResult.catch === 'function') {
                callbackResult.catch(callbackError => {
                    logger.error('fatal 回调执行失败', callbackError);
                });
            }
        } catch (callbackError) {
            logger.error('fatal 回调执行失败', callbackError);
        }
    };
    const protocol = new RelayProtocol({ store, logger, onFatal: handleFatal });
    protocol.attach(wss);

    const allowedOrigins = options.allowedOrigins || parseAllowedOrigins();
    const connectionsByIp = new Map();

    server.on('upgrade', (request, socket, head) => {
        if (!ready) {
            socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }
        const origin = request.headers.origin;
        if (origin && !allowedOrigins.has(origin)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }

        const remoteAddress = request.socket.remoteAddress || 'unknown';
        if ((connectionsByIp.get(remoteAddress) || 0) >= MAX_CONNECTIONS_PER_IP) {
            socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }

        wss.handleUpgrade(request, socket, head, ws => {
            connectionsByIp.set(remoteAddress, (connectionsByIp.get(remoteAddress) || 0) + 1);
            ws.once('close', () => {
                const remaining = Math.max(0, (connectionsByIp.get(remoteAddress) || 1) - 1);
                if (remaining === 0) connectionsByIp.delete(remoteAddress);
                else connectionsByIp.set(remoteAddress, remaining);
            });
            wss.emit('connection', ws, request);
        });
    });

    const heartbeatTimer = setInterval(() => protocol.closeStaleSessions(SESSION_TIMEOUT_MS), HEARTBEAT_INTERVAL_MS);
    const pruneTimer = setInterval(() => protocol.prune(), 60_000);
    const backupTimer = setInterval(() => {
        store.backup().catch(error => logger.error('数据库定时备份失败', error));
    }, BACKUP_INTERVAL_MS);
    heartbeatTimer.unref();
    pruneTimer.unref();
    backupTimer.unref();

    let closePromise = null;
    function close() {
        if (closePromise) return closePromise;
        closePromise = (async () => {
            ready = false;
            clearInterval(heartbeatTimer);
            clearInterval(pruneTimer);
            clearInterval(backupTimer);

            await fatalSessionClosePromise;
            await protocol.closeAllSessions();
            if (server.listening) {
                await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            }
            await store.close();
        })();
        return closePromise;
    }

    async function listen(port = options.port ?? Number(process.env.PORT || DEFAULT_PORT), host = options.host || process.env.HOST || '0.0.0.0') {
        await new Promise((resolve, reject) => {
            const onError = error => {
                server.off('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                server.off('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });
        ready = fatalError === null;
        await store.backup().catch(error => logger.warn('启动备份失败', error.message));
        const address = server.address();
        logger.info(`中继服务已启动: ${allowInsecure ? 'ws' : 'wss'}://${host}:${address.port}`);
        return address;
    }

    return {
        server,
        wss,
        protocol,
        store,
        listen,
        close,
        isReady: () => ready,
        getFatalError: () => fatalError
    };
}

async function main(options = {}) {
    const logger = options.logger || createLogger();
    const processRef = options.processRef || process;
    const exit = options.exit || ((code) => processRef.exit(code));
    const applicationFactory = options.applicationFactory || createApplication;
    const externalFatal = options.onFatal || (() => undefined);
    if (typeof externalFatal !== 'function') throw new TypeError('onFatal must be a function');
    let application;
    let terminating = false;

    const shutdown = async (signal, exitCode = 0) => {
        if (terminating) return;
        terminating = true;
        logger.info(`收到 ${signal}，开始优雅退出`);
        const forcedExit = setTimeout(() => exit(1), 10_000);
        forcedExit.unref();
        try {
            if (application) await application.close();
            clearTimeout(forcedExit);
            exit(exitCode);
        } catch (error) {
            logger.error('优雅退出失败', error);
            exit(1);
        }
    };

    processRef.once('SIGTERM', () => void shutdown('SIGTERM'));
    processRef.once('SIGINT', () => void shutdown('SIGINT'));
    processRef.once('uncaughtException', error => {
        logger.error('未捕获异常，进程将退出', error);
        void shutdown('uncaughtException', 1);
    });
    processRef.once('unhandledRejection', reason => {
        logger.error('未处理 Promise 拒绝，进程将退出', reason);
        void shutdown('unhandledRejection', 1);
    });

    try {
        assertSupportedNodeVersion(options.nodeVersion || processRef.versions?.node || process.versions.node);
        application = await applicationFactory({
            ...(options.applicationOptions || {}),
            logger,
            onFatal: (error) => {
                logger.error('中继进入 fail-stop，将以非零状态重启', error);
                try {
                    const callbackResult = externalFatal(error);
                    if (callbackResult && typeof callbackResult.catch === 'function') {
                        callbackResult.catch(callbackError => {
                            logger.error('fatal 回调执行失败', callbackError);
                        });
                    }
                } catch (callbackError) {
                    logger.error('fatal 回调执行失败', callbackError);
                }
                void shutdown('FATAL_STORAGE_COMMIT', 1);
            }
        });
        await application.listen();
    } catch (error) {
        logger.error('中继服务启动失败（不会降级为明文）', error);
        if (application) await application.close().catch(() => undefined);
        exit(1);
    }
}

if (require.main === module) void main();

module.exports = {
    MIN_NODE_MAJOR,
    V2_BACKUP_DIRECTORY,
    V2_DATA_FILENAME,
    assertSupportedNodeVersion,
    createApplication,
    loadTlsOptions,
    main,
    nodeMajor,
    parseAllowedOrigins,
    resolveStorePaths
};
