'use strict';

// Shell 脚本的写法检查。
//
// `$VAR` 后面紧跟中文或中文标点时必须写成 `${VAR}`：在非 UTF-8 环境（例如 CI）里，
// 较新的 bash 会把后面那个字符的首字节当成变量名的一部分，结果是「变量未定义」或取到空值。
// 本机通常是 UTF-8 环境，这类错误在本机测不出来。

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const IGNORED = /^(electron-app|vote)\//;

test('shell 脚本里变量名后紧跟非 ASCII 字符时使用花括号', () => {
    const scripts = execFileSync('git', ['ls-files', '-z', '*.sh'], { cwd: PROJECT_ROOT, encoding: 'utf8' })
        .split('\0')
        .filter((file) => file && !IGNORED.test(file));
    assert.ok(scripts.length > 5, '应当能找到仓库里的 shell 脚本');

    const offenders = [];
    for (const file of scripts) {
        const lines = fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8').split('\n');
        lines.forEach((line, index) => {
            if (/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line)) {
                offenders.push(`${file}:${index + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, []);
});
