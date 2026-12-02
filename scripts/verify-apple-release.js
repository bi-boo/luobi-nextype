#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SOURCE_COMMIT_PATTERN = /^[0-9a-f]{40}$/i;
const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;

function fail(message) {
    throw new Error(message);
}

function assertEqual(label, actual, expected) {
    if (actual !== expected) {
        fail(`${label}不匹配: ${actual || 'unknown'} != ${expected}`);
    }
}

function validateExpected(expected, includeBuild = false) {
    if (!expected.bundleId || !expected.version) fail('缺少预期 Bundle ID 或版本号');
    if (!TEAM_ID_PATTERN.test(expected.teamId || '')) fail('Apple Team ID 必须是 10 位大写字母或数字');
    if (!SOURCE_COMMIT_PATTERN.test(expected.sourceCommit || '')) fail('sourceCommit 必须是 40 位 Git commit');
    if (includeBuild && !/^\d+$/.test(expected.build || '')) fail('iOS 构建号必须是整数');
}

function validateMacMetadata(metadata, expected) {
    validateExpected(expected);
    assertEqual('macOS Bundle ID', metadata.bundleId, expected.bundleId);
    assertEqual('macOS 版本', metadata.version, expected.version);
    assertEqual('macOS Team ID', metadata.teamId, expected.teamId);
    assertEqual(
        'macOS sourceCommit',
        String(metadata.sourceCommit || '').toLowerCase(),
        expected.sourceCommit.toLowerCase()
    );
    if (!SOURCE_COMMIT_PATTERN.test(metadata.sourceCommit || '')) {
        fail('macOS 产物缺少有效的 40 位 sourceCommit');
    }
    if (!(metadata.authorities || []).some(authority => authority.startsWith('Developer ID Application:'))) {
        fail('macOS 产物不是 Developer ID Application 正式签名');
    }
    return metadata;
}

function validateIosMetadata(metadata, expected, now = new Date()) {
    validateExpected(expected, true);
    const channel = expected.channel || 'app-store';
    if (channel !== 'app-store') {
        fail(`iOS 公开发布只允许 app-store 渠道，当前为 ${channel}`);
    }

    assertEqual('iOS Bundle ID', metadata.bundleId, expected.bundleId);
    assertEqual('iOS 版本', metadata.version, expected.version);
    assertEqual('iOS 构建号', metadata.build, expected.build);
    assertEqual('iOS Team ID', metadata.teamId, expected.teamId);
    assertEqual(
        'iOS sourceCommit',
        String(metadata.sourceCommit || '').toLowerCase(),
        expected.sourceCommit.toLowerCase()
    );
    if (!SOURCE_COMMIT_PATTERN.test(metadata.sourceCommit || '')) {
        fail('iOS 产物缺少有效的 40 位 sourceCommit');
    }
    if (!(metadata.authorities || []).some(authority => authority.startsWith('Apple Distribution:'))) {
        fail('iOS 产物不是 Apple Distribution 正式签名');
    }

    const profile = metadata.profile || {};
    const entitlements = profile.Entitlements || {};
    const expectedApplicationIdentifier = `${expected.teamId}.${expected.bundleId}`;
    const profileTeams = Array.isArray(profile.TeamIdentifier) ? profile.TeamIdentifier : [];
    if (!profileTeams.includes(expected.teamId)) {
        fail('embedded.mobileprovision 的 TeamIdentifier 不匹配');
    }
    assertEqual(
        'embedded.mobileprovision application-identifier',
        entitlements['application-identifier'],
        expectedApplicationIdentifier
    );
    assertEqual(
        'embedded.mobileprovision team-identifier',
        entitlements['com.apple.developer.team-identifier'],
        expected.teamId
    );
    if (entitlements['get-task-allow'] !== false) {
        fail('iOS 发布配置必须显式设置 get-task-allow=false');
    }
    if (Object.hasOwn(profile, 'ProvisionedDevices')) {
        fail('iOS 公开发布不允许包含 ProvisionedDevices（ad-hoc/development profile）');
    }
    if (Object.hasOwn(profile, 'ProvisionsAllDevices')) {
        fail('iOS 公开发布不允许 ProvisionsAllDevices（enterprise profile）');
    }
    const expiration = new Date(profile.ExpirationDate);
    if (!Number.isFinite(expiration.getTime())) fail('embedded.mobileprovision 缺少有效过期时间');
    if (expiration.getTime() <= now.getTime()) fail('embedded.mobileprovision 已过期');
    return metadata;
}

function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        ...options
    });
    if (result.error) fail(`无法执行 ${command}: ${result.error.message}`);
    if (result.status !== 0) {
        const detail = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
        fail(`${command} ${args.join(' ')} 失败${detail ? `\n${detail}` : ''}`);
    }
    return `${result.stdout || ''}${result.stderr || ''}`;
}

function readPlist(plistPath) {
    const output = run('plutil', ['-convert', 'json', '-o', '-', plistPath]);
    try {
        return JSON.parse(output);
    } catch (error) {
        fail(`无法解析 plist ${plistPath}: ${error.message}`);
    }
}

function extractPlist(plistPath, keyPath, format = 'raw') {
    const output = run('plutil', ['-extract', keyPath, format, '-o', '-', plistPath]).trim();
    if (format === 'json') {
        try {
            return JSON.parse(output);
        } catch (error) {
            fail(`无法解析 plist 字段 ${keyPath}: ${error.message}`);
        }
    }
    return output;
}

function plistHasKey(plistPath, keyPath) {
    const result = spawnSync('plutil', ['-type', keyPath, plistPath], { encoding: 'utf8' });
    if (result.error) fail(`无法执行 plutil: ${result.error.message}`);
    return result.status === 0;
}

function readProvisioningProfile(plistPath) {
    const profile = {
        ExpirationDate: extractPlist(plistPath, 'ExpirationDate'),
        TeamIdentifier: extractPlist(plistPath, 'TeamIdentifier', 'json'),
        Entitlements: extractPlist(plistPath, 'Entitlements', 'json')
    };
    if (plistHasKey(plistPath, 'ProvisionedDevices')) profile.ProvisionedDevices = true;
    if (plistHasKey(plistPath, 'ProvisionsAllDevices')) profile.ProvisionsAllDevices = true;
    return profile;
}

function parseSigningInfo(output) {
    const authorities = [...output.matchAll(/^Authority=(.+)$/gm)].map(match => match[1].trim());
    const teamId = output.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim() || '';
    return { authorities, teamId };
}

function findApps(root, maxDepth) {
    const apps = [];
    function visit(current, depth) {
        if (depth > maxDepth) return;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const candidate = path.join(current, entry.name);
            if (entry.name.endsWith('.app')) {
                apps.push(candidate);
            } else {
                visit(candidate, depth + 1);
            }
        }
    }
    visit(root, 0);
    return apps;
}

function ensureDarwin() {
    if (process.platform !== 'darwin') fail('Apple 产物原生验证只能在 macOS 上执行');
}

function verifyMacArtifact(options) {
    ensureDarwin();
    const dmg = path.resolve(options.dmg || '');
    if (!fs.statSync(dmg, { throwIfNoEntry: false })?.isFile()) fail(`macOS DMG 不存在: ${dmg}`);
    const expected = {
        bundleId: options['bundle-id'],
        version: options.version,
        teamId: options['team-id'],
        sourceCommit: options['source-commit']
    };
    validateExpected(expected);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nextype-apple-mac-'));
    const mountPoint = path.join(tempRoot, 'volume');
    fs.mkdirSync(mountPoint);
    let mounted = false;
    try {
        run('xcrun', ['stapler', 'validate', dmg]);
        run('hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-mountpoint', mountPoint, '-quiet']);
        mounted = true;
        const apps = findApps(mountPoint, 1);
        if (apps.length !== 1) fail(`macOS DMG 必须且只能包含一个 .app，实际为 ${apps.length} 个`);
        const app = apps[0];
        const info = readPlist(path.join(app, 'Contents', 'Info.plist'));
        run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
        const signing = parseSigningInfo(run('codesign', ['-dv', '--verbose=4', app]));
        run('spctl', ['--assess', '--type', 'execute', '--verbose=4', app]);
        validateMacMetadata({
            bundleId: info.CFBundleIdentifier,
            version: info.CFBundleShortVersionString,
            sourceCommit: info.NextypeSourceCommit,
            teamId: signing.teamId,
            authorities: signing.authorities
        }, expected);
        return { dmg, app };
    } finally {
        if (mounted) spawnSync('hdiutil', ['detach', mountPoint, '-quiet'], { encoding: 'utf8' });
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

function verifyIosArtifact(options) {
    ensureDarwin();
    const ipa = path.resolve(options.ipa || '');
    if (!fs.statSync(ipa, { throwIfNoEntry: false })?.isFile()) fail(`iOS IPA 不存在: ${ipa}`);
    const expected = {
        bundleId: options['bundle-id'],
        version: options.version,
        build: options.build,
        teamId: options['team-id'],
        sourceCommit: options['source-commit'],
        channel: options.channel || 'app-store'
    };
    validateExpected(expected, true);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nextype-apple-ios-'));
    try {
        run('unzip', ['-q', ipa, '-d', tempRoot]);
        const payload = path.join(tempRoot, 'Payload');
        const apps = fs.existsSync(payload)
            ? fs.readdirSync(payload, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && entry.name.endsWith('.app'))
                .map(entry => path.join(payload, entry.name))
            : [];
        if (apps.length !== 1) fail(`iOS IPA 必须且只能包含一个 .app，实际为 ${apps.length} 个`);
        const app = apps[0];
        const info = readPlist(path.join(app, 'Info.plist'));
        const mobileProvision = path.join(app, 'embedded.mobileprovision');
        if (!fs.statSync(mobileProvision, { throwIfNoEntry: false })?.isFile()) {
            fail('iOS IPA 缺少 embedded.mobileprovision');
        }
        const decodedProfile = path.join(tempRoot, 'embedded-profile.plist');
        run('security', ['cms', '-D', '-i', mobileProvision, '-o', decodedProfile]);
        const profile = readProvisioningProfile(decodedProfile);
        run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
        const signing = parseSigningInfo(run('codesign', ['-dv', '--verbose=4', app]));
        validateIosMetadata({
            bundleId: info.CFBundleIdentifier,
            version: info.CFBundleShortVersionString,
            build: String(info.CFBundleVersion || ''),
            sourceCommit: info.NextypeSourceCommit,
            teamId: signing.teamId,
            authorities: signing.authorities,
            profile
        }, expected);
        return { ipa, app };
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

function parseOptions(args) {
    const options = {};
    for (let index = 0; index < args.length; index += 2) {
        const key = args[index];
        const value = args[index + 1];
        if (!key?.startsWith('--') || value === undefined || value.startsWith('--')) {
            fail(`无效参数: ${key || ''}`);
        }
        options[key.slice(2)] = value;
    }
    return options;
}

function usage() {
    return [
        '用法:',
        '  node scripts/verify-apple-release.js mac --dmg PATH --bundle-id ID --version VERSION --team-id TEAM --source-commit COMMIT',
        '  node scripts/verify-apple-release.js ios --ipa PATH --bundle-id ID --version VERSION --build BUILD --team-id TEAM --source-commit COMMIT [--channel app-store]'
    ].join('\n');
}

function main(argv = process.argv.slice(2)) {
    const [platform, ...rest] = argv;
    if (!['mac', 'ios'].includes(platform)) fail(usage());
    const options = parseOptions(rest);
    if (platform === 'mac') {
        const result = verifyMacArtifact(options);
        console.log(`✅ macOS 发布产物验证通过: ${result.dmg}`);
    } else {
        const result = verifyIosArtifact(options);
        console.log(`✅ iOS App Store 发布产物验证通过: ${result.ipa}`);
    }
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`❌ ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = {
    parseOptions,
    readProvisioningProfile,
    validateIosMetadata,
    validateMacMetadata,
    verifyIosArtifact,
    verifyMacArtifact
};
