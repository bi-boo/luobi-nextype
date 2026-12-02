#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TextDecoder } = require('node:util');

const WINDOWS_PRODUCT_NAME = '落笔 Nextype';

function sha256(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function normalizeThumbprint(value) {
    return typeof value === 'string' ? value.replace(/[^0-9a-f]/gi, '').toUpperCase() : '';
}

function runOpenSsl(openssl, args, options = {}) {
    const result = spawnSync(openssl, args, {
        encoding: options.binary ? null : 'utf8',
        input: options.input,
        maxBuffer: 1024 * 1024,
        windowsHide: true
    });
    if (result.error) {
        throw new Error(`Unable to run OpenSSL: ${result.error.message}`);
    }
    if (result.status !== 0) {
        const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : result.stderr;
        const stdout = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : result.stdout;
        throw new Error(`OpenSSL verification failed: ${(stderr || stdout || `exit ${result.status}`).trim()}`);
    }
    return result.stdout;
}

function publicKeySha256(publicKeyPath, openssl = 'openssl') {
    const der = runOpenSsl(openssl, ['pkey', '-pubin', '-in', path.resolve(publicKeyPath), '-outform', 'DER'], {
        binary: true
    });
    return crypto.createHash('sha256').update(der).digest('hex');
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeAttestationBytes(bytes) {
    if (bytes.length === 0) {
        throw new Error('Windows attestation is empty');
    }
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        throw new Error('Windows attestation must be UTF-8 without BOM');
    }
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new Error('Windows attestation is not valid UTF-8');
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`Windows attestation JSON is invalid: ${error.message}`);
    }
}

function assertTimestamp(timestamp) {
    if (!isPlainObject(timestamp)) {
        throw new Error('Windows attestation timestamp information is missing');
    }
    if (timestamp.type !== 'RFC3161') {
        throw new Error('Windows attestation timestamp type must be RFC3161');
    }
    for (const key of ['certificateSubject', 'certificateThumbprint', 'certificateSerialNumber', 'notBeforeUtc', 'notAfterUtc']) {
        if (typeof timestamp[key] !== 'string' || timestamp[key].trim() === '') {
            throw new Error(`Windows attestation timestamp ${key} is missing`);
        }
    }
    if (!/^[0-9A-F]{40}$/.test(normalizeThumbprint(timestamp.certificateThumbprint))) {
        throw new Error('Windows attestation timestamp certificate thumbprint is invalid');
    }
    if (!/^[0-9a-f]+$/i.test(timestamp.certificateSerialNumber)) {
        throw new Error('Windows attestation timestamp certificate serial number is invalid');
    }
    const notBefore = Date.parse(timestamp.notBeforeUtc);
    const notAfter = Date.parse(timestamp.notAfterUtc);
    if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter) || notBefore >= notAfter) {
        throw new Error('Windows attestation timestamp certificate validity is invalid');
    }
}

function verifyWindowsAttestation(options) {
    const {
        version,
        artifactPath,
        attestationPath,
        signaturePath,
        publicKeyPath,
        expectedPublicKeySha256,
        expectedSignerThumbprint,
        expectedSourceCommit,
        openssl = process.env.OPENSSL_BIN || 'openssl'
    } = options;

    const artifact = path.resolve(artifactPath);
    const attestation = path.resolve(attestationPath);
    const signature = path.resolve(signaturePath);
    const publicKey = path.resolve(publicKeyPath);
    const expectedKeyHash = String(expectedPublicKeySha256 || '').toLowerCase();
    const expectedThumbprint = normalizeThumbprint(expectedSignerThumbprint);
    const expectedCommit = String(expectedSourceCommit || '').toLowerCase();

    if (!/^\d+\.\d+\.\d+$/.test(version)) {
        throw new Error('Expected Windows version must be a strict semantic version');
    }
    if (!/^[0-9a-f]{64}$/.test(expectedKeyHash)) {
        throw new Error('Expected Windows attestation public key SHA-256 must contain 64 hexadecimal characters');
    }
    if (!/^[0-9A-F]{40}$/.test(expectedThumbprint)) {
        throw new Error('Expected Windows signer certificate thumbprint must contain 40 hexadecimal characters');
    }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedCommit)) {
        throw new Error('Expected Windows source commit must be a full Git object ID');
    }
    for (const [label, filePath] of [
        ['artifact', artifact],
        ['attestation', attestation],
        ['detached signature', signature],
        ['pinned public key', publicKey]
    ]) {
        if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
            throw new Error(`Windows ${label} file is missing: ${filePath}`);
        }
    }

    const actualKeyHash = publicKeySha256(publicKey, openssl);
    if (actualKeyHash !== expectedKeyHash) {
        throw new Error('Windows attestation public key SHA-256 mismatch');
    }

    // Verify the exact buffered bytes before decoding or trusting any JSON fields.
    const attestationBytes = fs.readFileSync(attestation);
    runOpenSsl(openssl, [
        'dgst',
        '-sha256',
        '-verify', publicKey,
        '-signature', signature
    ], { input: attestationBytes });

    const statement = decodeAttestationBytes(attestationBytes);
    if (!isPlainObject(statement)) {
        throw new Error('Windows attestation root must be a JSON object');
    }
    const expected = {
        platform: 'windows',
        version,
        productName: WINDOWS_PRODUCT_NAME,
        fileName: path.basename(artifact),
        sha256: sha256(artifact),
        signatureStatus: 'Valid',
        signerThumbprint: expectedThumbprint,
        sourceCommit: expectedCommit
    };
    for (const [key, value] of Object.entries(expected)) {
        let actual = statement[key];
        if (key === 'signerThumbprint') {
            actual = normalizeThumbprint(actual);
        } else if (key === 'sha256' || key === 'sourceCommit') {
            actual = String(actual ?? '').toLowerCase();
        }
        if (actual !== value) {
            throw new Error(`Windows attestation mismatch for ${key}: ${statement[key]} != ${value}`);
        }
    }
    if (typeof statement.signer !== 'string' || statement.signer.trim() === '') {
        throw new Error('Windows attestation signer subject is missing');
    }
    assertTimestamp(statement.timestamp);
    return expected;
}

function main() {
    const [
        command,
        version,
        artifactPath,
        attestationPath,
        signaturePath,
        publicKeyPath,
        expectedPublicKeySha256,
        expectedSignerThumbprint,
        expectedSourceCommit
    ] = process.argv.slice(2);
    if (
        command !== 'verify-windows' ||
        !version ||
        !artifactPath ||
        !attestationPath ||
        !signaturePath ||
        !publicKeyPath ||
        !expectedPublicKeySha256 ||
        !expectedSignerThumbprint ||
        !expectedSourceCommit
    ) {
        throw new Error(
            'Usage: release-artifacts.js verify-windows VERSION ARTIFACT ATTESTATION SIGNATURE PUBLIC_KEY_PEM EXPECTED_PUBLIC_KEY_SHA256 EXPECTED_THUMBPRINT EXPECTED_SOURCE_COMMIT'
        );
    }
    verifyWindowsAttestation({
        version,
        artifactPath,
        attestationPath,
        signaturePath,
        publicKeyPath,
        expectedPublicKeySha256,
        expectedSignerThumbprint,
        expectedSourceCommit
    });
    console.log(`Windows artifact attestation OK: ${path.basename(artifactPath)}`);
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}

module.exports = {
    WINDOWS_PRODUCT_NAME,
    normalizeThumbprint,
    publicKeySha256,
    sha256,
    verifyWindowsAttestation
};
