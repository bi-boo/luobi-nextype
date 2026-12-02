#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'website', 'app-store.json');
const INDEX_PATH = path.join(ROOT, 'website', 'index.html');
const START_MARKER = '<!-- APP_STORE_LINK_START -->';
const END_MARKER = '<!-- APP_STORE_LINK_END -->';
const APPLE_ICON = '<svg class="dl-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.71 19.5C17.88 20.74 17.03 21.95 15.66 21.97C14.32 22 13.89 21.18 12.37 21.18C10.84 21.18 10.37 21.95 9.1 22C7.79 22.05 6.8 20.68 5.96 19.47C4.25 17 2.94 12.45 4.7 9.39C5.57 7.87 7.13 6.91 8.82 6.88C10.1 6.86 11.32 7.75 12.11 7.75C12.89 7.75 14.37 6.68 15.92 6.84C16.57 6.87 18.39 7.1 19.56 8.82C19.47 8.88 17.39 10.1 17.41 12.63C17.43 15.65 20.08 16.66 20.09 16.69C20.06 16.79 19.68 18.12 18.71 19.5ZM13 3.5C13.73 2.67 14.94 2.04 15.94 2C16.07 3.17 15.6 4.35 14.9 5.19C14.21 6.04 13.04 6.7 11.95 6.61C11.8 5.37 12.36 4.26 13 3.5Z"/></svg>';

function validateAppStoreUrl(value) {
    if (value === '') return '';
    if (typeof value !== 'string') throw new Error('appStoreUrl 必须是字符串');
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('appStoreUrl 不是有效 URL');
    }
    if (url.protocol !== 'https:' || url.hostname !== 'apps.apple.com') {
        throw new Error('appStoreUrl 必须使用 https://apps.apple.com 官方域名');
    }
    if (!/\/id\d+(?:\/)?$/.test(url.pathname)) {
        throw new Error('appStoreUrl 必须包含 App Store 应用 id');
    }
    return url.toString();
}

function renderAppStoreBlock(appStoreUrl) {
    const content = appStoreUrl
        ? [
            `              <a href="${appStoreUrl}" class="dl-btn" data-nextype-app-store="configured">`,
            `                ${APPLE_ICON}`,
            '                <span class="dl-platform">iPhone</span>',
            '                <span class="dl-sub">App Store</span>',
            '              </a>'
        ]
        : [
            '              <span class="dl-btn dl-disabled" data-nextype-app-store="pending" role="status" aria-disabled="true">',
            `                ${APPLE_ICON}`,
            '                <span class="dl-platform">iPhone</span>',
            '                <span class="dl-sub">App Store 链接待配置</span>',
            '              </span>'
        ];
    return `${START_MARKER}\n${content.join('\n')}\n              ${END_MARKER}`;
}

function replaceBlock(html, block) {
    const start = html.indexOf(START_MARKER);
    const end = html.indexOf(END_MARKER);
    if (start < 0 || end < start || html.indexOf(START_MARKER, start + 1) >= 0 || html.indexOf(END_MARKER, end + 1) >= 0) {
        throw new Error('官网 App Store 入口标记必须且只能出现一次');
    }
    return `${html.slice(0, start)}${block}${html.slice(end + END_MARKER.length)}`;
}

function sync(command = 'check') {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const appStoreUrl = validateAppStoreUrl(config.appStoreUrl);
    const current = fs.readFileSync(INDEX_PATH, 'utf8');
    const expected = replaceBlock(current, renderAppStoreBlock(appStoreUrl));
    if (command === 'sync') {
        fs.writeFileSync(INDEX_PATH, expected, 'utf8');
        console.log(appStoreUrl ? '✅ 已生成 App Store 下载入口' : '✅ 已生成「App Store 链接待配置」状态');
        return;
    }
    if (!['check', 'require-configured'].includes(command)) {
        throw new Error('用法: node scripts/sync-app-store-link.js [check|require-configured|sync]');
    }
    if (current !== expected) throw new Error('官网 iOS 入口与 website/app-store.json 不一致，请执行 sync');
    if (command === 'require-configured' && !appStoreUrl) {
        throw new Error('正式发布前必须在 website/app-store.json 配置真实 App Store 链接并执行 sync');
    }
    console.log('✅ 官网 iOS 入口与 App Store 配置一致');
}

if (require.main === module) {
    try {
        sync(process.argv[2] || 'check');
    } catch (error) {
        console.error(`❌ ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { renderAppStoreBlock, replaceBlock, sync, validateAppStoreUrl };
