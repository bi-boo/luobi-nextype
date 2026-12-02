#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const VERSION_FILES = [
    'NextypeMac/package.json',
    'NextypeMac/package-lock.json',
    'NextypeMac/src-tauri/tauri.conf.json',
    'NextypeMac/src-tauri/Cargo.toml',
    'NextypeMac/src-tauri/Cargo.lock',
    'NextypeMac/src-tauri/src/utils/config.rs',
    'NextypeWindows/package.json',
    'NextypeWindows/package-lock.json',
    'NextypeWindows/src-tauri/tauri.conf.json',
    'NextypeWindows/src-tauri/Cargo.toml',
    'NextypeWindows/src-tauri/Cargo.lock',
    'NextypeWindows/src-tauri/src/utils/config.rs',
    'NextypeAndroid/app/build.gradle.kts',
    'NextypeApp/NextypeApp.xcodeproj/project.pbxproj',
    'relay-server/package.json',
    'relay-server/package-lock.json',
    'website/version.json'
];

function file(relativePath) {
    return path.join(ROOT, relativePath);
}

function read(relativePath) {
    return fs.readFileSync(file(relativePath), 'utf8');
}

function write(relativePath, value) {
    fs.writeFileSync(file(relativePath), value, 'utf8');
}

function readJson(relativePath) {
    return JSON.parse(read(relativePath));
}

function writeJson(relativePath, value) {
    write(relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

function updateManifestVersion(relativePath, nextVersion) {
    const manifest = readJson(relativePath);
    if (!SEMVER.test(manifest.version || '')) {
        throw new Error(`${relativePath}: invalid or missing project version`);
    }
    manifest.version = nextVersion;
    writeJson(relativePath, manifest);
}

function updatePackageLockVersion(relativePath, nextVersion) {
    const lock = readJson(relativePath);
    if (!SEMVER.test(lock.version || '') || !lock.packages || !lock.packages['']) {
        throw new Error(`${relativePath}: invalid npm package lock root`);
    }
    lock.version = nextVersion;
    lock.packages[''].version = nextVersion;
    writeJson(relativePath, lock);
}

function replaceChecked(relativePath, pattern, replacement, expectedCount = 1) {
    const source = read(relativePath);
    const countPattern = new RegExp(
        pattern.source,
        pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    );
    const matches = [...source.matchAll(countPattern)];
    if (matches.length !== expectedCount) {
        throw new Error(`${relativePath}: expected ${expectedCount} version matches, found ${matches.length}`);
    }
    write(relativePath, source.replace(pattern, replacement));
}

function capture(relativePath, pattern, label) {
    const match = read(relativePath).match(pattern);
    if (!match) throw new Error(`${relativePath}: cannot read ${label}`);
    return match[1];
}

function cargoLockVersion(relativePath, packageName) {
    const escapedName = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return capture(
        relativePath,
        new RegExp(`\\[\\[package\\]\\]\\nname = "${escapedName}"\\nversion = "([^"]+)"`),
        `${packageName} Cargo.lock version`
    );
}

function collectVersions() {
    const iosProject = read('NextypeApp/NextypeApp.xcodeproj/project.pbxproj');
    const macPackageLock = readJson('NextypeMac/package-lock.json');
    const windowsPackageLock = readJson('NextypeWindows/package-lock.json');
    const relayPackageLock = readJson('relay-server/package-lock.json');
    const iosMarketing = [...iosProject.matchAll(/MARKETING_VERSION = (\d+\.\d+\.\d+);/g)].map(match => match[1]);
    const iosBuild = [...iosProject.matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g)].map(match => match[1]);
    if (iosMarketing.length !== 2 || iosBuild.length !== 2) {
        throw new Error('NextypeApp project must contain exactly two version/build settings');
    }

    return {
        'mac.package': readJson('NextypeMac/package.json').version,
        'mac.package-lock': macPackageLock.version,
        'mac.package-lock-root': macPackageLock.packages?.['']?.version,
        'mac.tauri': readJson('NextypeMac/src-tauri/tauri.conf.json').version,
        'mac.cargo': capture('NextypeMac/src-tauri/Cargo.toml', /\[package\][\s\S]*?\nversion = "([^"]+)"/, 'Cargo version'),
        'mac.cargo-lock': cargoLockVersion('NextypeMac/src-tauri/Cargo.lock', 'nextype-tauri'),
        'mac.config-default': capture('NextypeMac/src-tauri/src/utils/config.rs', /fn default_version\(\) -> String \{\s*"([^"]+)"\.to_string\(\)/, 'default config version'),
        'mac.config-instance': capture('NextypeMac/src-tauri/src/utils/config.rs', /\n\s*version:\s*"([^"]+)"\.to_string\(\),/, 'default config instance version'),
        'windows.package': readJson('NextypeWindows/package.json').version,
        'windows.package-lock': windowsPackageLock.version,
        'windows.package-lock-root': windowsPackageLock.packages?.['']?.version,
        'windows.tauri': readJson('NextypeWindows/src-tauri/tauri.conf.json').version,
        'windows.cargo': capture('NextypeWindows/src-tauri/Cargo.toml', /\[package\][\s\S]*?\nversion = "([^"]+)"/, 'Cargo version'),
        'windows.cargo-lock': cargoLockVersion('NextypeWindows/src-tauri/Cargo.lock', 'nextype-windows'),
        'windows.config-default': capture('NextypeWindows/src-tauri/src/utils/config.rs', /fn default_version\(\) -> String \{\s*"([^"]+)"\.to_string\(\)/, 'default config version'),
        'windows.config-instance': capture('NextypeWindows/src-tauri/src/utils/config.rs', /\n\s*version:\s*"([^"]+)"\.to_string\(\),/, 'default config instance version'),
        'android.versionName': capture('NextypeAndroid/app/build.gradle.kts', /versionName = "([^"]+)"/, 'Android versionName'),
        'ios.marketing.debug': iosMarketing[0],
        'ios.marketing.release': iosMarketing[1],
        'relay.package': readJson('relay-server/package.json').version,
        'relay.package-lock': relayPackageLock.version,
        'relay.package-lock-root': relayPackageLock.packages?.['']?.version,
        'website.version': readJson('website/version.json').version
    };
}

function expectedBuildNumber(version) {
    const [major, minor, patch] = version.split('.').map(Number);
    if (minor > 99 || patch > 99) {
        throw new Error(`Version ${version} exceeds the two-digit Android/iOS build-number scheme`);
    }
    const buildNumber = major * 10_000 + minor * 100 + patch;
    if (!Number.isSafeInteger(buildNumber) || buildNumber < 1 || buildNumber > 2_100_000_000) {
        throw new Error(`Version ${version} exceeds the supported Android versionCode range`);
    }
    return String(buildNumber);
}

function check(expected = readJson('website/version.json').version) {
    if (!SEMVER.test(expected)) throw new Error(`Invalid semantic version: ${expected}`);
    const versions = collectVersions();
    const mismatches = Object.entries(versions).filter(([, actual]) => actual !== expected);

    const androidBuild = capture('NextypeAndroid/app/build.gradle.kts', /versionCode = (\d+)/, 'Android versionCode');
    const iosBuilds = [...read('NextypeApp/NextypeApp.xcodeproj/project.pbxproj').matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g)]
        .map(match => match[1]);
    const expectedBuild = expectedBuildNumber(expected);
    const websiteBuild = String(readJson('website/version.json').buildNumber);
    if (websiteBuild !== expectedBuild) mismatches.push(['website.buildNumber', websiteBuild]);
    if (androidBuild !== expectedBuild) mismatches.push(['android.versionCode', androidBuild]);
    iosBuilds.forEach((actual, index) => {
        if (actual !== expectedBuild) mismatches.push([`ios.build.${index}`, actual]);
    });

    if (mismatches.length > 0) {
        const detail = mismatches.map(([name, actual]) => `  - ${name}: ${actual} (expected ${expected})`).join('\n');
        throw new Error(`Release version contract failed:\n${detail}`);
    }
    return { version: expected, buildNumber: expectedBuild, components: versions };
}

function setVersion(nextVersion) {
    if (!SEMVER.test(nextVersion)) throw new Error(`Invalid semantic version: ${nextVersion}`);
    const current = readJson('website/version.json').version;
    if (!SEMVER.test(current)) throw new Error(`Invalid current semantic version: ${current}`);
    const buildNumber = expectedBuildNumber(nextVersion);
    const snapshots = new Map(VERSION_FILES.map(relativePath => [relativePath, read(relativePath)]));

    try {

    for (const relativePath of [
        'NextypeMac/package.json',
        'NextypeWindows/package.json',
        'relay-server/package.json'
    ]) {
        updateManifestVersion(relativePath, nextVersion);
    }
    for (const relativePath of [
        'NextypeMac/package-lock.json',
        'NextypeWindows/package-lock.json',
        'relay-server/package-lock.json'
    ]) {
        updatePackageLockVersion(relativePath, nextVersion);
    }
    for (const relativePath of [
        'NextypeMac/src-tauri/tauri.conf.json',
        'NextypeWindows/src-tauri/tauri.conf.json'
    ]) {
        replaceChecked(relativePath, /"version": "\d+\.\d+\.\d+"/, `"version": "${nextVersion}"`);
    }
    for (const relativePath of ['NextypeMac/src-tauri/Cargo.toml', 'NextypeWindows/src-tauri/Cargo.toml']) {
        replaceChecked(relativePath, /(?<=\[package\]\nname = "[^"]+"\n)version = "\d+\.\d+\.\d+"/, `version = "${nextVersion}"`);
    }
    replaceChecked(
        'NextypeMac/src-tauri/Cargo.lock',
        /(\[\[package\]\]\nname = "nextype-tauri"\nversion = ")\d+\.\d+\.\d+("\n)/,
        `$1${nextVersion}$2`
    );
    replaceChecked(
        'NextypeWindows/src-tauri/Cargo.lock',
        /(\[\[package\]\]\nname = "nextype-windows"\nversion = ")\d+\.\d+\.\d+("\n)/,
        `$1${nextVersion}$2`
    );
    for (const relativePath of [
        'NextypeMac/src-tauri/src/utils/config.rs',
        'NextypeWindows/src-tauri/src/utils/config.rs'
    ]) {
        replaceChecked(
            relativePath,
            /(fn default_version\(\) -> String \{\s*)"\d+\.\d+\.\d+"\.to_string\(\)/,
            `$1"${nextVersion}".to_string()`
        );
        replaceChecked(
            relativePath,
            /(version:\s*)"\d+\.\d+\.\d+"\.to_string\(\)/,
            `$1"${nextVersion}".to_string()`
        );
    }

    replaceChecked('NextypeAndroid/app/build.gradle.kts', /versionCode = \d+/, `versionCode = ${buildNumber}`);
    replaceChecked('NextypeAndroid/app/build.gradle.kts', /versionName = "\d+\.\d+\.\d+"/, `versionName = "${nextVersion}"`);
    replaceChecked(
        'NextypeApp/NextypeApp.xcodeproj/project.pbxproj',
        /CURRENT_PROJECT_VERSION = \d+;/g,
        `CURRENT_PROJECT_VERSION = ${buildNumber};`,
        2
    );
    replaceChecked(
        'NextypeApp/NextypeApp.xcodeproj/project.pbxproj',
        /MARKETING_VERSION = \d+\.\d+\.\d+;/g,
        `MARKETING_VERSION = ${nextVersion};`,
        2
    );

    const website = readJson('website/version.json');
    website.version = nextVersion;
    website.buildNumber = Number(buildNumber);
    website.releaseDate = new Date().toISOString().slice(0, 10);
    writeJson('website/version.json', website);

    check(nextVersion);
    return { previousVersion: current, version: nextVersion, buildNumber };
    } catch (error) {
        for (const [relativePath, contents] of snapshots) {
            write(relativePath, contents);
        }
        throw error;
    }
}

function nextVersion(current, selector) {
    if (SEMVER.test(selector)) return selector;
    const [major, minor, patch] = current.split('.').map(Number);
    if (selector === 'major') return `${major + 1}.0.0`;
    if (selector === 'minor') return `${major}.${minor + 1}.0`;
    if (selector === 'patch') return `${major}.${minor}.${patch + 1}`;
    throw new Error(`Version selector must be patch, minor, major, or x.y.z: ${selector}`);
}

function main() {
    const command = process.argv[2] || 'check';
    if (command === 'check') {
        const result = check(process.argv[3]);
        console.log(`Version contract OK: ${result.version} (build ${result.buildNumber})`);
        return;
    }
    if (command === 'set') {
        const current = readJson('website/version.json').version;
        const selected = nextVersion(current, process.argv[3] || 'patch');
        const result = setVersion(selected);
        console.log(`Version updated: ${result.previousVersion} -> ${result.version} (build ${result.buildNumber})`);
        return;
    }
    throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}

module.exports = { check, collectVersions, expectedBuildNumber, nextVersion };
