const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
    atomicWriteJson,
    CommitUncertainError,
    DataCorruptionError,
    TrustStore
} = require('../trust-store');

async function createFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nextype-trust-store-'));
    const dataFile = path.join(root, 'trust_relationships.json');
    const backupDir = path.join(root, 'backups');

    t.after(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    return { root, dataFile, backupDir };
}

test('init creates a valid empty database when the data file is missing', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    const store = new TrustStore({ dataFile, backupDir });

    const loaded = await store.init();

    assert.deepEqual(loaded, { devices: {}, pairings: [] });
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, 'utf8')), loaded);
    await store.close();
});

test('concurrent mutations are serialized and only resolve after durable persistence', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    const store = new TrustStore({ dataFile, backupDir });
    await store.init();

    const updates = [];
    for (let index = 0; index < 20; index += 1) {
        updates.push(store.updateDevice('phone-1', {
            name: `Phone ${index}`,
            role: 'client',
            platform: 'ios',
            authTokenHash: `hash-${index}`
        }));
    }
    for (let index = 0; index < 20; index += 1) {
        updates.push(store.updateDevice(`device-${index}`, {
            name: `Device ${index}`,
            role: index % 2 === 0 ? 'client' : 'server'
        }));
    }

    await Promise.all(updates);

    const onDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.equal(onDisk.devices['phone-1'].name, 'Phone 19');
    assert.equal(onDisk.devices['phone-1'].authTokenHash, 'hash-19');
    assert.equal(Object.keys(onDisk.devices).length, 21);
    assert.deepEqual(store.getDevice('phone-1'), onDisk.devices['phone-1']);
    await store.close();
});

test('pairing operations persist, aliases are scoped to the requesting side, and revoked pairs are inactive', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    const store = new TrustStore({ dataFile, backupDir });
    await store.init();
    await store.updateDevice('mac-1', { name: 'Office Mac', role: 'server' });
    await store.updateDevice('phone-1', { name: 'Phone', role: 'client' });

    const added = await store.addPairing('mac-1', 'phone-1');
    assert.equal(added.created, true);
    assert.equal(store.isPaired('mac-1', 'phone-1'), true);

    await store.setAlias('phone-1', 'mac-1', 'My work computer');
    assert.equal(store.getTrustedDevices('phone-1')[0].customName, 'My work computer');
    assert.equal(store.getTrustedDevices('mac-1')[0].customName, null);

    assert.equal(await store.removePairing('phone-1', 'mac-1', 'phone-1'), true);
    assert.equal(store.isPaired('mac-1', 'phone-1'), false);
    assert.deepEqual(store.getTrustedDevices('phone-1'), []);

    const onDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.equal(onDisk.pairings[0].status, 'revoked');
    assert.equal(onDisk.pairings[0].revokedBy, 'phone-1');
    await store.close();
});

test('recover policy restores the newest valid backup and preserves the corrupt primary for forensics', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(dataFile, '{broken json', 'utf8');
    await fs.writeFile(
        path.join(backupDir, 'trust_relationships_2026-01-01T00-00-00-000Z.json'),
        JSON.stringify({ devices: { old: { name: 'Old' } }, pairings: [] }),
        'utf8'
    );
    const expected = {
        devices: { latest: { name: 'Latest', role: 'server' } },
        pairings: []
    };
    await fs.writeFile(
        path.join(backupDir, 'trust_relationships_2026-02-01T00-00-00-000Z.json'),
        JSON.stringify(expected),
        'utf8'
    );

    const store = new TrustStore({ dataFile, backupDir, corruptionPolicy: 'recover' });
    assert.deepEqual(await store.init(), expected);
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, 'utf8')), expected);

    const backupNames = await fs.readdir(backupDir);
    assert.equal(backupNames.some((name) => name.includes('.corrupt-')), true);
    await store.close();
});

test('fail-fast policy never replaces a corrupt primary, even when a backup exists', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(dataFile, '{broken json', 'utf8');
    await fs.writeFile(
        path.join(backupDir, 'trust_relationships_2026-02-01T00-00-00-000Z.json'),
        JSON.stringify({ devices: {}, pairings: [] }),
        'utf8'
    );

    const store = new TrustStore({ dataFile, backupDir, corruptionPolicy: 'fail-fast' });
    await assert.rejects(store.init(), DataCorruptionError);
    assert.equal(await fs.readFile(dataFile, 'utf8'), '{broken json');
});

test('recover policy fails fast when no valid backup exists', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(dataFile, '{broken primary', 'utf8');
    await fs.writeFile(
        path.join(backupDir, 'trust_relationships_2026-02-01T00-00-00-000Z.json'),
        '{broken backup',
        'utf8'
    );

    const store = new TrustStore({ dataFile, backupDir });
    await assert.rejects(store.init(), DataCorruptionError);
    assert.equal(await fs.readFile(dataFile, 'utf8'), '{broken primary');
});

test('backup creates unique validated snapshots and enforces retention', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    const store = new TrustStore({ dataFile, backupDir, maxBackups: 2 });
    await store.init();
    await store.updateDevice('mac-1', { name: 'Mac', role: 'server' });

    const first = await store.backup();
    const second = await store.backup();
    const third = await store.backup();

    assert.notEqual(first, second);
    assert.notEqual(second, third);
    const backups = (await fs.readdir(backupDir)).filter((name) => name.endsWith('.json'));
    assert.equal(backups.length, 2);
    for (const name of backups) {
        assert.doesNotThrow(() => JSON.parse(require('node:fs').readFileSync(path.join(backupDir, name), 'utf8')));
    }
    await store.close();
});

test('close flushes queued writes and rejects later mutations', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    const store = new TrustStore({ dataFile, backupDir });
    await store.init();
    const pending = store.updateDevice('mac-1', { name: 'Mac', role: 'server' });

    await store.close();
    await pending;
    assert.equal(JSON.parse(await fs.readFile(dataFile, 'utf8')).devices['mac-1'].name, 'Mac');
    await assert.rejects(
        store.updateDevice('phone-1', { name: 'Phone', role: 'client' }),
        /closed/i
    );
});

test('write APIs always return promises, including validation failures', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    const store = new TrustStore({ dataFile, backupDir });
    await store.init();

    const invalidUpdate = store.updateDevice('', { name: 'Invalid' });
    const invalidPairing = store.addPairing('same', 'same');

    assert.equal(typeof invalidUpdate?.then, 'function');
    assert.equal(typeof invalidPairing?.then, 'function');
    await assert.rejects(invalidUpdate, /deviceId/i);
    await assert.rejects(invalidPairing, /itself/i);
    await store.close();
});

test('a failed atomic write does not mutate memory or poison later queued writes', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    let failWrites = false;
    const store = new TrustStore({
        dataFile,
        backupDir,
        atomicWriter: async (target, database) => {
            if (failWrites) throw new Error('simulated disk failure');
            return atomicWriteJson(target, database);
        }
    });
    await store.init();
    await store.updateDevice('mac-1', { name: 'Before', role: 'server' });

    failWrites = true;
    await assert.rejects(
        store.updateDevice('mac-1', { name: 'Must not commit', role: 'server' }),
        /simulated disk failure/
    );
    assert.equal(store.getDevice('mac-1').name, 'Before');

    failWrites = false;
    await store.updateDevice('mac-1', { name: 'After', role: 'server' });
    assert.equal(store.getDevice('mac-1').name, 'After');
    assert.equal(JSON.parse(await fs.readFile(dataFile, 'utf8')).devices['mac-1'].name, 'After');
    await store.close();
});

test('rename 成功后首次目录 fsync 失败会有限重试并正常提交', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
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
    await store.updateDevice('mac-1', { name: 'Mac', role: 'server' });
    await store.updateDevice('phone-1', { name: 'Phone', role: 'client' });

    failDirectorySync = true;
    const pairingWrite = store.addPairing('mac-1', 'phone-1');
    const queuedAliasWrite = store.setAlias('phone-1', 'mac-1', 'Recovered Mac');
    const [result, aliasUpdated] = await Promise.all([pairingWrite, queuedAliasWrite]);

    assert.equal(result.created, true);
    assert.equal(aliasUpdated, true);
    assert.equal(store.isPaired('mac-1', 'phone-1'), true);
    assert.equal(store.getTrustedDevices('phone-1')[0].customName, 'Recovered Mac');
    const onDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.equal(onDisk.pairings[0].status, 'active');
    assert.equal(onDisk.pairings[0].aliases['phone-1'], 'Recovered Mac');
    await store.close();

    const restarted = new TrustStore({ dataFile, backupDir });
    await restarted.init();
    assert.equal(restarted.isPaired('mac-1', 'phone-1'), true);
    assert.deepEqual(restarted.snapshot(), onDisk);
    await restarted.close();
});

test('目录 fsync 持续失败即使回读匹配也进入 fail-stop，后续写入不得继续', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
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
            }
        })
    });
    await store.init();
    await store.updateDevice('mac-1', { name: 'Mac', role: 'server' });
    await store.updateDevice('phone-1', { name: 'Phone', role: 'client' });

    failDirectorySync = true;
    const pairingWrite = store.addPairing('mac-1', 'phone-1');
    const queuedAliasWrite = store.setAlias('phone-1', 'mac-1', 'Must not run');
    await assert.rejects(pairingWrite, error => (
        error instanceof CommitUncertainError
        && error.readbackMatched === true
        && error.durabilityConfirmed === false
    ));
    await assert.rejects(queuedAliasWrite, CommitUncertainError);
    assert.equal(syncAttempts, 3);
    await assert.rejects(
        store.updateDevice('mac-1', { name: 'Must not run', role: 'server' }),
        CommitUncertainError
    );

    const visibleOnDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.equal(visibleOnDisk.pairings[0].status, 'active');
    assert.equal(visibleOnDisk.pairings[0].aliases, undefined);
    await store.close();

    const restarted = new TrustStore({ dataFile, backupDir });
    await restarted.init();
    assert.equal(restarted.isPaired('mac-1', 'phone-1'), true);
    assert.equal(restarted.getTrustedDevices('phone-1')[0].customName, null);
    await restarted.close();
});

test('rename 后目录 fsync 持续失败且回读失败时明确标记提交不确定', async (t) => {
    const { dataFile } = await createFixture(t);
    let syncAttempts = 0;
    const expected = {
        devices: { 'mac-1': { name: 'Mac', role: 'server' } },
        pairings: []
    };

    await assert.rejects(
        atomicWriteJson(dataFile, expected, {
            directorySyncAttempts: 2,
            directorySyncRetryDelayMs: 0,
            syncDirectoryFn: async () => {
                syncAttempts += 1;
                const error = new Error('persistent directory fsync failure');
                error.code = 'EIO';
                throw error;
            },
            readFileFn: async () => {
                throw new Error('simulated readback failure');
            }
        }),
        error => (
            error instanceof CommitUncertainError
            && error.authoritativeDatabase === null
            && error.readbackMatched === false
            && error.durabilityConfirmed === false
        )
    );
    assert.equal(syncAttempts, 2);
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, 'utf8')), expected);
});

test('atomic writer 显式返回 durabilityConfirmed=false 时不得当作成功', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
    let reportUnconfirmed = false;
    const store = new TrustStore({
        dataFile,
        backupDir,
        atomicWriter: async (target, database) => {
            const result = await atomicWriteJson(target, database);
            if (!reportUnconfirmed) return result;
            return {
                ...result,
                durabilityConfirmed: false,
                durabilityError: new Error('simulated unconfirmed durability')
            };
        }
    });
    await store.init();
    await store.updateDevice('mac-1', { name: 'Mac', role: 'server' });
    await store.updateDevice('phone-1', { name: 'Phone', role: 'client' });

    reportUnconfirmed = true;
    await assert.rejects(
        store.addPairing('mac-1', 'phone-1'),
        error => error instanceof CommitUncertainError && error.readbackMatched === true
    );
    await assert.rejects(store.backup(), CommitUncertainError);
    assert.equal(
        JSON.parse(await fs.readFile(dataFile, 'utf8')).pairings[0].status,
        'active'
    );
    await store.close();
});

test('rename 前写入失败仍会拒绝 mutation，内存与重启后都无配对关系', async (t) => {
    const { dataFile, backupDir } = await createFixture(t);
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
    await store.updateDevice('mac-1', { name: 'Mac', role: 'server' });
    await store.updateDevice('phone-1', { name: 'Phone', role: 'client' });

    failBeforeRename = true;
    await assert.rejects(
        store.addPairing('mac-1', 'phone-1'),
        /pre-rename failure/
    );
    assert.equal(store.isPaired('mac-1', 'phone-1'), false);
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, 'utf8')).pairings, []);
    failBeforeRename = false;
    await store.close();

    const restarted = new TrustStore({ dataFile, backupDir });
    await restarted.init();
    assert.equal(restarted.isPaired('mac-1', 'phone-1'), false);
    await restarted.close();
});
