const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_CORRUPTION_POLICIES = new Set(['recover', 'fail-fast']);
const DEFAULT_DIRECTORY_SYNC_ATTEMPTS = 3;
const DEFAULT_DIRECTORY_SYNC_RETRY_DELAY_MS = 10;

class DataCorruptionError extends Error {
    constructor(message, options = {}) {
        super(message, options);
        this.name = 'DataCorruptionError';
        this.source = options.source;
    }
}

class CommitUncertainError extends Error {
    constructor(message, options = {}) {
        super(message, { cause: options.cause });
        this.name = 'CommitUncertainError';
        this.filePath = options.filePath;
        this.authoritativeDatabase = options.authoritativeDatabase || null;
        this.readbackMatched = options.readbackMatched === true;
        this.durabilityConfirmed = false;
        this.commitUncertain = true;
    }
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function databasesEqual(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

function assertIdentifier(value, fieldName) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new TypeError(`${fieldName} must be a non-empty string`);
    }
    if (RESERVED_OBJECT_KEYS.has(value)) {
        throw new TypeError(`${fieldName} uses a reserved object key`);
    }
}

function assertOptionalString(record, fieldName, source) {
    if (
        Object.prototype.hasOwnProperty.call(record, fieldName)
        && record[fieldName] !== null
        && typeof record[fieldName] !== 'string'
    ) {
        throw new DataCorruptionError(`${source}: ${fieldName} must be a string or null`, { source });
    }
}

function validateDatabase(value, source = 'database') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new DataCorruptionError(`${source}: root must be an object`, { source });
    }
    if (!value.devices || typeof value.devices !== 'object' || Array.isArray(value.devices)) {
        throw new DataCorruptionError(`${source}: devices must be an object`, { source });
    }
    if (!Array.isArray(value.pairings)) {
        throw new DataCorruptionError(`${source}: pairings must be an array`, { source });
    }

    const devices = {};
    for (const [deviceId, device] of Object.entries(value.devices)) {
        try {
            assertIdentifier(deviceId, 'deviceId');
        } catch (error) {
            throw new DataCorruptionError(`${source}: invalid deviceId`, { source, cause: error });
        }
        if (!device || typeof device !== 'object' || Array.isArray(device)) {
            throw new DataCorruptionError(`${source}: device ${deviceId} must be an object`, { source });
        }
        for (const fieldName of [
            'name',
            'role',
            'platform',
            'firstSeen',
            'lastSeen',
            'customName',
            'authTokenHash'
        ]) {
            assertOptionalString(device, fieldName, source);
        }
        devices[deviceId] = clone(device);
    }

    const pairings = value.pairings.map((pairing, index) => {
        if (!pairing || typeof pairing !== 'object' || Array.isArray(pairing)) {
            throw new DataCorruptionError(`${source}: pairing ${index} must be an object`, { source });
        }
        for (const fieldName of ['id', 'deviceA', 'deviceB', 'status']) {
            if (typeof pairing[fieldName] !== 'string' || pairing[fieldName] === '') {
                throw new DataCorruptionError(`${source}: pairing ${index}.${fieldName} is invalid`, { source });
            }
        }
        if (!['active', 'revoked'].includes(pairing.status)) {
            throw new DataCorruptionError(`${source}: pairing ${index}.status is invalid`, { source });
        }
        try {
            assertIdentifier(pairing.deviceA, `pairings[${index}].deviceA`);
            assertIdentifier(pairing.deviceB, `pairings[${index}].deviceB`);
        } catch (error) {
            throw new DataCorruptionError(`${source}: pairing ${index} has an invalid device id`, {
                source,
                cause: error
            });
        }
        for (const fieldName of ['createdAt', 'updatedAt', 'revokedBy']) {
            assertOptionalString(pairing, fieldName, source);
        }
        if (pairing.aliases !== undefined) {
            if (!pairing.aliases || typeof pairing.aliases !== 'object' || Array.isArray(pairing.aliases)) {
                throw new DataCorruptionError(`${source}: pairing ${index}.aliases must be an object`, { source });
            }
            for (const [ownerId, alias] of Object.entries(pairing.aliases)) {
                try {
                    assertIdentifier(ownerId, `pairings[${index}].aliases owner`);
                } catch (error) {
                    throw new DataCorruptionError(`${source}: pairing ${index} has an invalid alias owner`, {
                        source,
                        cause: error
                    });
                }
                if (typeof alias !== 'string') {
                    throw new DataCorruptionError(`${source}: pairing ${index} alias must be a string`, { source });
                }
            }
        }
        return clone(pairing);
    });

    return { devices, pairings };
}

function parseDatabase(raw, source) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new DataCorruptionError(`${source}: invalid JSON`, { source, cause: error });
    }
    return validateDatabase(parsed, source);
}

async function syncDirectory(directory) {
    let handle;
    try {
        handle = await fsp.open(directory, 'r');
        await handle.sync();
    } finally {
        await handle?.close();
    }
}

function wait(delayMs) {
    if (delayMs <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, delayMs));
}

function confirmDurableWriteResult(filePath, expectedDatabase, writeResult, source) {
    const expected = validateDatabase(expectedDatabase, `${source}: expected database`);
    const authoritativeDatabase = writeResult?.authoritativeDatabase
        ? validateDatabase(
            writeResult.authoritativeDatabase,
            `${source}: atomic writer result`
        )
        : expected;
    if (!databasesEqual(authoritativeDatabase, expected)) {
        throw new CommitUncertainError(
            `${filePath}: atomic writer returned a different authoritative database`,
            { filePath, authoritativeDatabase, readbackMatched: false }
        );
    }
    if (writeResult?.durabilityConfirmed === false) {
        throw new CommitUncertainError(
            `${filePath}: atomic writer did not confirm directory durability`,
            {
                cause: writeResult.durabilityError,
                filePath,
                authoritativeDatabase,
                readbackMatched: true
            }
        );
    }
    return authoritativeDatabase;
}

async function syncDirectoryWithRetry(directory, syncDirectoryFn, attempts, retryDelayMs) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            await syncDirectoryFn(directory);
            return;
        } catch (error) {
            lastError = error;
            if (attempt < attempts) await wait(retryDelayMs);
        }
    }
    throw lastError;
}

async function atomicWriteJson(filePath, database, options = {}) {
    const syncDirectoryFn = options.syncDirectoryFn || syncDirectory;
    const readFileFn = options.readFileFn || fsp.readFile;
    const directorySyncAttempts = options.directorySyncAttempts
        ?? DEFAULT_DIRECTORY_SYNC_ATTEMPTS;
    const directorySyncRetryDelayMs = options.directorySyncRetryDelayMs
        ?? DEFAULT_DIRECTORY_SYNC_RETRY_DELAY_MS;
    if (typeof syncDirectoryFn !== 'function' || typeof readFileFn !== 'function') {
        throw new TypeError('atomic write hooks must be functions');
    }
    if (!Number.isInteger(directorySyncAttempts) || directorySyncAttempts < 1) {
        throw new TypeError('directorySyncAttempts must be a positive integer');
    }
    if (!Number.isInteger(directorySyncRetryDelayMs) || directorySyncRetryDelayMs < 0) {
        throw new TypeError('directorySyncRetryDelayMs must be a non-negative integer');
    }
    const directory = path.dirname(filePath);
    const basename = path.basename(filePath);
    const temporaryPath = path.join(
        directory,
        `.${basename}.${process.pid}.${randomUUID()}.tmp`
    );
    const expected = validateDatabase(database, `${filePath}: atomic write input`);
    const payload = `${JSON.stringify(expected, null, 2)}\n`;
    let handle;

    await fsp.mkdir(directory, { recursive: true });
    try {
        handle = await fsp.open(temporaryPath, 'wx', 0o600);
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await fsp.rename(temporaryPath, filePath);
        try {
            await syncDirectoryWithRetry(
                directory,
                syncDirectoryFn,
                directorySyncAttempts,
                directorySyncRetryDelayMs
            );
        } catch (durabilityError) {
            // rename 已成功但目录项未确认持久化时，回读只能用于记录当前
            // 可见状态，不能把「当前可读」当成「掉电后仍在」。调用方必须 fail-stop。
            let authoritativeDatabase;
            try {
                const raw = await readFileFn(filePath, 'utf8');
                authoritativeDatabase = parseDatabase(raw, `${filePath}: post-rename readback`);
            } catch (readbackError) {
                throw new CommitUncertainError(
                    `${filePath}: rename succeeded but authoritative readback failed`,
                    { cause: readbackError, filePath, readbackMatched: false }
                );
            }
            if (!databasesEqual(authoritativeDatabase, expected)) {
                throw new CommitUncertainError(
                    `${filePath}: post-rename readback differs from intended database`,
                    {
                        cause: durabilityError,
                        filePath,
                        authoritativeDatabase,
                        readbackMatched: false
                    }
                );
            }
            throw new CommitUncertainError(
                `${filePath}: rename is visible but directory durability is unconfirmed`,
                {
                    cause: durabilityError,
                    filePath,
                    authoritativeDatabase,
                    readbackMatched: true
                }
            );
        }
        return { authoritativeDatabase: expected, durabilityConfirmed: true };
    } catch (error) {
        await handle?.close().catch(() => {});
        await fsp.unlink(temporaryPath).catch(() => {});
        throw error;
    }
}

class TrustStore {
    constructor({
        dataFile,
        backupDir = path.join(path.dirname(dataFile || ''), 'backups'),
        corruptionPolicy = 'recover',
        maxBackups = 7,
        clock = () => new Date(),
        atomicWriter = atomicWriteJson
    } = {}) {
        if (!dataFile || typeof dataFile !== 'string') {
            throw new TypeError('dataFile is required');
        }
        if (!VALID_CORRUPTION_POLICIES.has(corruptionPolicy)) {
            throw new TypeError('corruptionPolicy must be recover or fail-fast');
        }
        if (!Number.isInteger(maxBackups) || maxBackups < 1) {
            throw new TypeError('maxBackups must be a positive integer');
        }
        if (typeof atomicWriter !== 'function') {
            throw new TypeError('atomicWriter must be a function');
        }

        this.dataFile = path.resolve(dataFile);
        this.backupDir = path.resolve(backupDir);
        this.corruptionPolicy = corruptionPolicy;
        this.maxBackups = maxBackups;
        this.clock = clock;
        this.atomicWriter = atomicWriter;

        this._database = null;
        this._initialized = false;
        this._closing = false;
        this._closed = false;
        this._closePromise = null;
        this._fatalError = null;
        this._initPromise = null;
        this._queue = Promise.resolve();
    }

    async init() {
        if (this._closed) {
            throw new Error('TrustStore is closed');
        }
        if (this._initialized) {
            return this.snapshot();
        }
        if (!this._initPromise) {
            this._initPromise = this._initialize();
        }

        try {
            await this._initPromise;
            return this.snapshot();
        } catch (error) {
            this._initPromise = null;
            throw error;
        }
    }

    async load() {
        return this.init();
    }

    async _initialize() {
        try {
            const raw = await fsp.readFile(this.dataFile, 'utf8');
            this._database = this._parse(raw, this.dataFile);
        } catch (error) {
            if (error.code === 'ENOENT') {
                const empty = { devices: {}, pairings: [] };
                const writeResult = await this.atomicWriter(this.dataFile, empty);
                this._database = confirmDurableWriteResult(
                    this.dataFile,
                    empty,
                    writeResult,
                    `${this.dataFile}: initialization`
                );
            } else if (error instanceof DataCorruptionError) {
                if (this.corruptionPolicy === 'fail-fast') {
                    throw error;
                }
                this._database = await this._recoverFromBackup(error);
            } else {
                throw error;
            }
        }
        this._initialized = true;
    }

    _parse(raw, source) {
        return parseDatabase(raw, source);
    }

    async _recoverFromBackup(primaryError) {
        const candidates = await this._listBackupFiles();
        for (const candidate of candidates) {
            try {
                const raw = await fsp.readFile(candidate, 'utf8');
                const recovered = this._parse(raw, candidate);
                await this._preserveCorruptPrimary();
                const writeResult = await this.atomicWriter(this.dataFile, recovered);
                return confirmDurableWriteResult(
                    this.dataFile,
                    recovered,
                    writeResult,
                    `${this.dataFile}: recovery`
                );
            } catch (error) {
                if (!(error instanceof DataCorruptionError) && error.code !== 'ENOENT') {
                    throw error;
                }
            }
        }

        throw new DataCorruptionError(
            `${this.dataFile}: corrupt database and no valid backup is available`,
            { source: this.dataFile, cause: primaryError }
        );
    }

    async _preserveCorruptPrimary() {
        await fsp.mkdir(this.backupDir, { recursive: true });
        const timestamp = this._timestamp();
        const basename = path.basename(this.dataFile, path.extname(this.dataFile));
        const destination = path.join(
            this.backupDir,
            `${basename}.corrupt-${timestamp}-${randomUUID()}.json`
        );
        await fsp.copyFile(this.dataFile, destination, fs.constants.COPYFILE_EXCL);
        return destination;
    }

    async _listBackupFiles() {
        const basename = path.basename(this.dataFile, path.extname(this.dataFile));
        let entries;
        try {
            entries = await fsp.readdir(this.backupDir, { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }

        return entries
            .filter((entry) => (
                entry.isFile()
                && entry.name.startsWith(`${basename}_`)
                && entry.name.endsWith('.json')
            ))
            .map((entry) => path.join(this.backupDir, entry.name))
            .sort((left, right) => right.localeCompare(left));
    }

    _timestamp() {
        return this._now().toISOString().replaceAll(':', '-').replaceAll('.', '-');
    }

    _now() {
        const value = this.clock();
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) {
            throw new TypeError('clock must return a valid date');
        }
        return date;
    }

    _nowIso() {
        return this._now().toISOString();
    }

    _ensureReady() {
        if (this._fatalError) {
            throw this._fatalError;
        }
        if (!this._initialized || !this._database) {
            throw new Error('TrustStore is not initialized');
        }
        if (this._closing || this._closed) {
            throw new Error('TrustStore is closed');
        }
    }

    _ensureQueuedExecutionReady() {
        if (this._fatalError) throw this._fatalError;
        if (!this._initialized || !this._database) {
            throw new Error('TrustStore is not initialized');
        }
        if (this._closed) throw new Error('TrustStore is closed');
    }

    _enqueue(operation) {
        let result;
        try {
            this._ensureReady();
            result = this._queue.then(() => {
                // 调用入队后，前一个写入仍可能进入持久性不确定状态。
                // 执行前再检查一次，避免后续写入覆盖待重启裁决的权威文件。
                this._ensureQueuedExecutionReady();
                return operation();
            });
        } catch (error) {
            return Promise.reject(error);
        }
        this._queue = result.then(() => undefined, () => undefined);
        return result;
    }

    _mutate(mutator) {
        return this._enqueue(async () => {
            const next = clone(this._database);
            const mutation = mutator(next);
            if (mutation.changed === false) {
                return clone(mutation.result);
            }
            const validated = validateDatabase(next, 'in-memory mutation');
            let writeResult;
            try {
                writeResult = await this.atomicWriter(this.dataFile, validated);
                const authoritativeDatabase = confirmDurableWriteResult(
                    this.dataFile,
                    validated,
                    writeResult,
                    `${this.dataFile}: mutation`
                );
                this._database = authoritativeDatabase;
            } catch (error) {
                if (!(error instanceof CommitUncertainError)) throw error;
                if (error.authoritativeDatabase) {
                    this._database = validateDatabase(
                        error.authoritativeDatabase,
                        `${this.dataFile}: uncertain authoritative database`
                    );
                }
                this._fatalError = error;
                throw error;
            }
            return clone(mutation.result);
        });
    }

    snapshot() {
        this._ensureReady();
        return clone(this._database);
    }

    getDevice(deviceId) {
        this._ensureReady();
        assertIdentifier(deviceId, 'deviceId');
        const device = this._database.devices[deviceId];
        return device ? clone(device) : null;
    }

    async updateDevice(deviceId, info = {}) {
        assertIdentifier(deviceId, 'deviceId');
        if (!info || typeof info !== 'object' || Array.isArray(info)) {
            return Promise.reject(new TypeError('device info must be an object'));
        }

        return this._mutate((database) => {
            const now = this._nowIso();
            const existing = database.devices[deviceId];
            const device = existing ? { ...existing } : {
                name: 'Unknown',
                role: 'unknown',
                platform: 'unknown',
                firstSeen: now
            };

            for (const fieldName of ['name', 'role', 'platform']) {
                if (Object.prototype.hasOwnProperty.call(info, fieldName)) {
                    if (typeof info[fieldName] !== 'string') {
                        throw new TypeError(`${fieldName} must be a string`);
                    }
                    if (info[fieldName] !== '') {
                        device[fieldName] = info[fieldName];
                    }
                }
            }
            if (Object.prototype.hasOwnProperty.call(info, 'authTokenHash')) {
                if (info.authTokenHash === null || info.authTokenHash === '') {
                    delete device.authTokenHash;
                } else if (typeof info.authTokenHash === 'string') {
                    device.authTokenHash = info.authTokenHash;
                } else {
                    throw new TypeError('authTokenHash must be a string or null');
                }
            }
            device.lastSeen = now;
            database.devices[deviceId] = device;
            return { changed: true, result: device };
        });
    }

    async addPairing(deviceA, deviceB) {
        assertIdentifier(deviceA, 'deviceA');
        assertIdentifier(deviceB, 'deviceB');
        if (deviceA === deviceB) {
            return Promise.reject(new TypeError('cannot pair a device with itself'));
        }

        return this._mutate((database) => {
            const now = this._nowIso();
            let pairing = database.pairings.find((candidate) => (
                (candidate.deviceA === deviceA && candidate.deviceB === deviceB)
                || (candidate.deviceA === deviceB && candidate.deviceB === deviceA)
            ));

            if (pairing?.status === 'active') {
                return { changed: false, result: { pairing, created: false } };
            }
            if (pairing) {
                pairing.status = 'active';
                pairing.updatedAt = now;
                delete pairing.revokedBy;
                return { changed: true, result: { pairing, created: false } };
            }

            pairing = {
                id: randomUUID(),
                deviceA,
                deviceB,
                status: 'active',
                createdAt: now,
                updatedAt: now
            };
            database.pairings.push(pairing);
            return { changed: true, result: { pairing, created: true } };
        });
    }

    async removePairing(deviceA, deviceB, revokedBy = deviceA) {
        assertIdentifier(deviceA, 'deviceA');
        assertIdentifier(deviceB, 'deviceB');
        assertIdentifier(revokedBy, 'revokedBy');

        return this._mutate((database) => {
            const pairing = database.pairings.find((candidate) => (
                candidate.status === 'active'
                && (
                    (candidate.deviceA === deviceA && candidate.deviceB === deviceB)
                    || (candidate.deviceA === deviceB && candidate.deviceB === deviceA)
                )
            ));
            if (!pairing) {
                return { changed: false, result: false };
            }
            pairing.status = 'revoked';
            pairing.updatedAt = this._nowIso();
            pairing.revokedBy = revokedBy;
            return { changed: true, result: true };
        });
    }

    isPaired(deviceA, deviceB) {
        this._ensureReady();
        assertIdentifier(deviceA, 'deviceA');
        assertIdentifier(deviceB, 'deviceB');
        return this._database.pairings.some((pairing) => (
            pairing.status === 'active'
            && (
                (pairing.deviceA === deviceA && pairing.deviceB === deviceB)
                || (pairing.deviceA === deviceB && pairing.deviceB === deviceA)
            )
        ));
    }

    getTrustedDevices(deviceId) {
        this._ensureReady();
        assertIdentifier(deviceId, 'deviceId');

        return this._database.pairings
            .filter((pairing) => (
                pairing.status === 'active'
                && (pairing.deviceA === deviceId || pairing.deviceB === deviceId)
            ))
            .map((pairing) => {
                const targetId = pairing.deviceA === deviceId ? pairing.deviceB : pairing.deviceA;
                const target = this._database.devices[targetId] || {
                    name: 'Unknown',
                    role: 'unknown'
                };
                return {
                    id: targetId,
                    name: target.name || 'Unknown',
                    customName: pairing.aliases?.[deviceId] ?? target.customName ?? null,
                    role: target.role || 'unknown',
                    pairedAt: pairing.createdAt || null
                };
            });
    }

    async setAlias(ownerId, targetId, alias) {
        assertIdentifier(ownerId, 'ownerId');
        assertIdentifier(targetId, 'targetId');
        if (alias !== null && alias !== undefined && typeof alias !== 'string') {
            return Promise.reject(new TypeError('alias must be a string or null'));
        }

        return this._mutate((database) => {
            const pairing = database.pairings.find((candidate) => (
                candidate.status === 'active'
                && (
                    (candidate.deviceA === ownerId && candidate.deviceB === targetId)
                    || (candidate.deviceA === targetId && candidate.deviceB === ownerId)
                )
            ));
            if (!pairing || !database.devices[targetId]) {
                return { changed: false, result: false };
            }

            const normalizedAlias = alias?.trim() || '';
            pairing.aliases = pairing.aliases || {};
            if (normalizedAlias === '') {
                if (!Object.prototype.hasOwnProperty.call(pairing.aliases, ownerId)) {
                    return { changed: false, result: true };
                }
                delete pairing.aliases[ownerId];
                if (Object.keys(pairing.aliases).length === 0) {
                    delete pairing.aliases;
                }
            } else {
                if (pairing.aliases[ownerId] === normalizedAlias) {
                    return { changed: false, result: true };
                }
                pairing.aliases[ownerId] = normalizedAlias;
            }
            pairing.updatedAt = this._nowIso();
            return { changed: true, result: true };
        });
    }

    backup() {
        return this._enqueue(async () => {
            await fsp.mkdir(this.backupDir, { recursive: true });
            const basename = path.basename(this.dataFile, path.extname(this.dataFile));
            const backupPath = path.join(
                this.backupDir,
                `${basename}_${this._timestamp()}-${randomUUID()}.json`
            );
            const writeResult = await this.atomicWriter(backupPath, this._database);
            confirmDurableWriteResult(
                backupPath,
                this._database,
                writeResult,
                `${backupPath}: backup`
            );
            await this._rotateBackups();
            return backupPath;
        });
    }

    async _rotateBackups() {
        const backups = await this._listBackupFiles();
        const expired = backups.slice(this.maxBackups);
        await Promise.all(expired.map((filePath) => fsp.unlink(filePath)));
    }

    async flush() {
        await this._queue;
    }

    async close() {
        if (this._closed) return;
        if (this._closePromise) return this._closePromise;
        this._closing = true;
        this._closePromise = (async () => {
            await this._queue;
            this._closed = true;
        })();
        return this._closePromise;
    }
}

module.exports = {
    CommitUncertainError,
    DataCorruptionError,
    TrustStore,
    atomicWriteJson,
    parseDatabase,
    validateDatabase
};
