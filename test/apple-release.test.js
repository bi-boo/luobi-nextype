'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    validateIosMetadata,
    validateMacMetadata
} = require('../scripts/verify-apple-release');
const {
    renderAppStoreBlock,
    sync,
    validateAppStoreUrl
} = require('../scripts/sync-app-store-link');

const sourceCommit = '0123456789abcdef0123456789abcdef01234567';
const teamId = 'ABCDE12345';
const bundleId = 'com.nextype.app';

function iosExpected(overrides = {}) {
    return {
        bundleId,
        version: '2.0.0',
        build: '20000',
        teamId,
        sourceCommit,
        channel: 'app-store',
        ...overrides
    };
}

function appStoreProfile(overrides = {}) {
    return {
        ExpirationDate: '2030-01-01T00:00:00.000Z',
        TeamIdentifier: [teamId],
        Entitlements: {
            'application-identifier': `${teamId}.${bundleId}`,
            'com.apple.developer.team-identifier': teamId,
            'get-task-allow': false
        },
        ...overrides
    };
}

function iosMetadata(overrides = {}) {
    return {
        bundleId,
        version: '2.0.0',
        build: '20000',
        teamId,
        sourceCommit,
        authorities: [`Apple Distribution: Nextype (${teamId})`],
        profile: appStoreProfile(),
        ...overrides
    };
}

test('Apple 产物必须嵌入与发布 HEAD 一致的 sourceCommit', () => {
    assert.throws(
        () => validateMacMetadata({
            bundleId,
            version: '2.0.0',
            teamId,
            sourceCommit: '',
            authorities: [`Developer ID Application: Nextype (${teamId})`]
        }, { bundleId, version: '2.0.0', teamId, sourceCommit }),
        /sourceCommit/
    );
    assert.throws(
        () => validateIosMetadata(iosMetadata({ sourceCommit: undefined }), iosExpected(), new Date('2026-01-01')),
        /sourceCommit/
    );
});

test('macOS 正式门禁拒绝 ad-hoc 或开发签名', () => {
    assert.throws(
        () => validateMacMetadata({
            bundleId,
            version: '2.0.0',
            teamId,
            sourceCommit,
            authorities: []
        }, { bundleId, version: '2.0.0', teamId, sourceCommit }),
        /Developer ID Application/
    );
});

test('iOS 正式门禁拒绝 development 签名和 ad-hoc profile', () => {
    assert.throws(
        () => validateIosMetadata(iosMetadata({
            authorities: [`Apple Development: Nextype (${teamId})`],
            profile: appStoreProfile({
                ProvisionedDevices: ['0000000000000000000000000000000000000000'],
                Entitlements: {
                    ...appStoreProfile().Entitlements,
                    'get-task-allow': true
                }
            })
        }), iosExpected(), new Date('2026-01-01')),
        /Apple Distribution/
    );
    assert.throws(
        () => validateIosMetadata(iosMetadata({
            profile: appStoreProfile({
                ProvisionedDevices: ['0000000000000000000000000000000000000000']
            })
        }), iosExpected(), new Date('2026-01-01')),
        /ProvisionedDevices/
    );
});

test('iOS 公开发布拒绝错误渠道和 enterprise profile', () => {
    assert.throws(
        () => validateIosMetadata(iosMetadata(), iosExpected({ channel: 'release-testing' }), new Date('2026-01-01')),
        /只允许 app-store/
    );
    assert.throws(
        () => validateIosMetadata(iosMetadata({
            profile: appStoreProfile({ ProvisionsAllDevices: true })
        }), iosExpected(), new Date('2026-01-01')),
        /ProvisionsAllDevices/
    );
});

test('iOS App Store 元数据完整时通过门禁', () => {
    assert.doesNotThrow(
        () => validateIosMetadata(iosMetadata(), iosExpected(), new Date('2026-01-01'))
    );
});

test('官网 iOS 入口只接受 App Store 官方链接', () => {
    assert.equal(validateAppStoreUrl(''), '');
    assert.throws(
        () => validateAppStoreUrl('https://github.com/bi-boo/luobi-nextype/releases/latest'),
        /apps\.apple\.com/
    );
    assert.match(
        validateAppStoreUrl('https://apps.apple.com/cn/app/nextype/id1234567890'),
        /^https:\/\/apps\.apple\.com\//
    );
    assert.match(renderAppStoreBlock(''), /源码自行构建/);
    assert.match(renderAppStoreBlock(''), /href="https:\/\/github\.com\/bi-boo\/luobi-nextype\/tree\/main\/NextypeApp"/);
    assert.throws(() => sync('require-configured'), /用法/);
});
