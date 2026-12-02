const assert = require('node:assert/strict');
const os = require('node:os');
const test = require('node:test');

const { createRemoteClient, normalizeConfig } = require('../remote-admin');

test('normalizeConfig expands home paths and rejects unsafe host or user values', () => {
    const config = normalizeConfig({
        host: 'relay.example.com',
        user: 'ubuntu',
        keyPath: '~/.ssh/nextype.pem',
        remotePath: '/home/ubuntu/relay-server/trust_relationships_v2.json'
    });

    assert.equal(config.keyPath, `${os.homedir()}/.ssh/nextype.pem`);
    assert.throws(() => normalizeConfig({ ...config, host: 'host; reboot' }), /host/i);
    assert.throws(() => normalizeConfig({ ...config, user: 'ubuntu -oProxyCommand=x' }), /user/i);
});

test('saveData sends JSON through stdin and never interpolates untrusted values into a shell command', () => {
    const calls = [];
    const spawn = (command, args, options) => {
        calls.push({ command, args, options });
        return { status: 0, stdout: '', stderr: '' };
    };
    const client = createRemoteClient({
        host: 'relay.example.com',
        user: 'ubuntu',
        keyPath: '/tmp/key.pem',
        remotePath: '/home/ubuntu/relay-server/trust_relationships_v2.json'
    }, { spawn });
    const hostileName = '$(touch /tmp/owned); `id`; "quoted"\nnext-command';

    client.saveData({
        devices: { victim: { name: hostileName, role: 'client' } },
        pairings: []
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'ssh');
    assert.equal(calls[0].options.shell, false);
    assert.match(calls[0].options.input, /\$\(touch \/tmp\/owned\)/);
    assert.equal(calls[0].args.join(' ').includes(hostileName), false);
    assert.equal(calls[0].args.join(' ').includes('touch /tmp/owned'), false);
    assert.match(calls[0].args.join(' '), /pm2 stop/);
    assert.match(calls[0].args.join(' '), /pm2 restart/);
});

test('fetchData parses stdout and fixed admin commands use argv-based ssh execution', () => {
    const calls = [];
    const spawn = (command, args, options) => {
        calls.push({ command, args, options });
        return {
            status: 0,
            stdout: JSON.stringify({ devices: {}, pairings: [] }),
            stderr: ''
        };
    };
    const client = createRemoteClient({
        host: 'relay.example.com',
        user: 'ubuntu',
        keyPath: '/tmp/key.pem',
        remotePath: '/home/ubuntu/relay-server/trust_relationships_v2.json'
    }, { spawn });

    assert.deepEqual(client.fetchData(), { devices: {}, pairings: [] });
    client.runAdminCommand('logs');
    assert.throws(() => client.runAdminCommand('pm2 restart attacker-controlled'), /admin command/i);

    assert.equal(calls.length, 2);
    assert.equal(calls.every((call) => call.command === 'ssh'), true);
    assert.equal(calls.every((call) => call.options.shell === false), true);
    assert.equal(calls[0].args.includes('-o'), true);
    assert.equal(calls[0].args.includes('StrictHostKeyChecking=yes'), true);
});

test('SSH config alias is used without a stale hard-coded key', () => {
    const calls = [];
    const client = createRemoteClient({
        sshTarget: 'nextype',
        remotePath: '/home/ubuntu/relay-server/trust_relationships_v2.json'
    }, {
        spawn: (command, args, options) => {
            calls.push({ command, args, options });
            return { status: 0, stdout: '{"devices":{},"pairings":[]}', stderr: '' };
        }
    });

    assert.deepEqual(client.fetchData(), { devices: {}, pairings: [] });
    assert.equal(calls[0].args.includes('-i'), false);
    assert.equal(calls[0].args.includes('nextype'), true);
    assert.throws(
        () => normalizeConfig({ sshTarget: '-oProxyCommand=bad', remotePath: '/tmp/data.json' }),
        /sshTarget/i
    );
});
