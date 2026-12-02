const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const {
    WINDOWS_PRODUCT_NAME,
    publicKeySha256,
    verifyWindowsAttestation
} = require('../scripts/release-artifacts');

test('Windows release scripts keep a PowerShell 5.1-compatible signing contract', () => {
    for (const fileName of ['build-windows-release.ps1', 'verify-windows-release.ps1']) {
        const bytes = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', fileName));
        assert.equal(bytes.some((byte) => byte > 0x7f), false, `${fileName} must remain ASCII for Windows PowerShell 5.1`);
        const source = bytes.toString('ascii');
        assert.doesNotMatch(source, /\?\?=?|ForEach-Object\s+-Parallel|utf8NoBOM/i);
    }

    const buildSource = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'build-windows-release.ps1'), 'ascii');
    assert.match(buildSource, /certificateThumbprint = \$thumbprint/);
    assert.match(buildSource, /timestampUrl = \$TimestampUrl/);
    assert.match(buildSource, /tsp = \$true/);
    assert.match(buildSource, /SetAccessRuleProtection\(\$true, \$false\)/);

    const verifySource = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'verify-windows-release.ps1'), 'ascii');
    assert.match(verifySource, /Get-AuthenticodeSignature/);
    assert.match(verifySource, /TimeStamperCertificate/);
    assert.match(verifySource, /GetRSAPrivateKey/);
    assert.match(verifySource, /RSASignaturePadding\]::Pkcs1/);
    assert.match(verifySource, /System\.Text\.UTF8Encoding\(\$false\)/);
});

test('Windows release attestation is cryptographically pinned before JSON is trusted', async (t) => {
    const opensslProbe = spawnSync('openssl', ['version'], { encoding: 'utf8' });
    if (opensslProbe.status !== 0) {
        t.skip('OpenSSL is required for cross-platform attestation verification');
        return;
    }

    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nextype-windows-attestation-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));

    const version = '2.0.0';
    const sourceCommit = 'c'.repeat(40);
    const signerThumbprint = 'A'.repeat(40);
    const artifactPath = path.join(root, `Nextype_${version}_x64-setup.exe`);
    const attestationPath = `${artifactPath}.attestation.json`;
    const signaturePath = `${attestationPath}.sig`;
    const publicKeyPath = path.join(root, 'windows-attestation-public.pem');
    const wrongPublicKeyPath = path.join(root, 'wrong-public.pem');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const wrongKeyPair = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    await fsp.writeFile(publicKeyPath, publicKey, 'ascii');
    await fsp.writeFile(wrongPublicKeyPath, wrongKeyPair.publicKey, 'ascii');

    const originalArtifact = Buffer.from('MZ\0signed Nextype fixture');
    const statement = {
        platform: 'windows',
        version,
        productName: WINDOWS_PRODUCT_NAME,
        fileName: path.basename(artifactPath),
        sha256: crypto.createHash('sha256').update(originalArtifact).digest('hex'),
        signatureStatus: 'Valid',
        signer: 'CN=Nextype Test Signing',
        signerThumbprint,
        sourceCommit,
        timestamp: {
            type: 'RFC3161',
            certificateSubject: 'CN=Test RFC3161 TSA',
            certificateThumbprint: 'B'.repeat(40),
            certificateSerialNumber: '01A2B3C4',
            notBeforeUtc: '2026-01-01T00:00:00.000Z',
            notAfterUtc: '2030-01-01T00:00:00.000Z'
        }
    };

    async function writeSignedStatement(value, prefix = Buffer.alloc(0)) {
        const json = Buffer.from(JSON.stringify(value), 'utf8');
        const bytes = Buffer.concat([prefix, json]);
        const signature = crypto.sign('sha256', bytes, {
            key: privateKey,
            padding: crypto.constants.RSA_PKCS1_PADDING
        });
        await fsp.writeFile(attestationPath, bytes);
        await fsp.writeFile(signaturePath, signature);
    }

    async function resetFixture() {
        await fsp.writeFile(artifactPath, originalArtifact);
        await writeSignedStatement(statement);
    }

    const expectedPublicKeySha256 = publicKeySha256(publicKeyPath);
    const baseOptions = {
        version,
        artifactPath,
        attestationPath,
        signaturePath,
        publicKeyPath,
        expectedPublicKeySha256,
        expectedSignerThumbprint: signerThumbprint,
        expectedSourceCommit: sourceCommit
    };

    await t.test('accepts a valid RSA PKCS1 SHA-256 attestation', async () => {
        await resetFixture();
        assert.equal(verifyWindowsAttestation(baseOptions).sha256, statement.sha256);
    });

    await t.test('rejects tampered JSON before parsing its claims', async () => {
        await resetFixture();
        const tampered = (await fsp.readFile(attestationPath, 'utf8')).replace(version, '9.9.9');
        await fsp.writeFile(attestationPath, tampered, 'utf8');
        assert.throws(() => verifyWindowsAttestation(baseOptions), /OpenSSL verification failed/);
    });

    await t.test('rejects a forged artifact even when the statement is still signed', async () => {
        await resetFixture();
        await fsp.writeFile(artifactPath, 'MZ forged artifact', 'utf8');
        assert.throws(() => verifyWindowsAttestation(baseOptions), /mismatch for sha256/);
    });

    await t.test('rejects an unexpected source commit', async () => {
        await resetFixture();
        assert.throws(
            () => verifyWindowsAttestation({ ...baseOptions, expectedSourceCommit: 'd'.repeat(40) }),
            /mismatch for sourceCommit/
        );
    });

    await t.test('rejects an unexpected Authenticode signer thumbprint', async () => {
        await resetFixture();
        assert.throws(
            () => verifyWindowsAttestation({ ...baseOptions, expectedSignerThumbprint: 'D'.repeat(40) }),
            /mismatch for signerThumbprint/
        );
    });

    await t.test('requires signed trusted timestamp information', async () => {
        await fsp.writeFile(artifactPath, originalArtifact);
        await writeSignedStatement({ ...statement, timestamp: null });
        assert.throws(() => verifyWindowsAttestation(baseOptions), /timestamp information is missing/);
    });

    await t.test('rejects the wrong pinned public key', async () => {
        await resetFixture();
        assert.throws(
            () => verifyWindowsAttestation({
                ...baseOptions,
                publicKeyPath: wrongPublicKeyPath,
                expectedPublicKeySha256: publicKeySha256(wrongPublicKeyPath)
            }),
            /OpenSSL verification failed/
        );
    });

    await t.test('rejects a public key whose canonical SHA-256 is not pinned', async () => {
        await resetFixture();
        assert.throws(
            () => verifyWindowsAttestation({ ...baseOptions, expectedPublicKeySha256: 'f'.repeat(64) }),
            /public key SHA-256 mismatch/
        );
    });

    await t.test('rejects signed JSON containing a UTF-8 BOM', async () => {
        await fsp.writeFile(artifactPath, originalArtifact);
        await writeSignedStatement(statement, Buffer.from([0xef, 0xbb, 0xbf]));
        assert.throws(() => verifyWindowsAttestation(baseOptions), /UTF-8 without BOM/);
    });
});
