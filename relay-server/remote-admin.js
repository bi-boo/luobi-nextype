const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { validateDatabase } = require('./trust-store');

const ADMIN_COMMANDS = Object.freeze({
    logs: 'pm2 logs nextype-relay-v2 --lines 20 --nostream',
    restart: 'pm2 restart nextype-relay-v2'
});

function normalizeConfig(config = {}) {
    const normalized = {
        sshTarget: config.sshTarget,
        host: config.host,
        user: config.user,
        keyPath: config.keyPath,
        remotePath: config.remotePath,
        pm2Name: config.pm2Name || 'nextype-relay-v2'
    };

    if (
        normalized.sshTarget !== undefined
        && normalized.sshTarget !== null
        && normalized.sshTarget !== ''
    ) {
        if (
            typeof normalized.sshTarget !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9._@:-]*$/.test(normalized.sshTarget)
        ) {
            throw new TypeError('sshTarget is invalid');
        }
        normalized.host = null;
        normalized.user = null;
        normalized.keyPath = null;
    } else {
        normalized.sshTarget = null;
        if (
            typeof normalized.host !== 'string'
            || !/^(?:[A-Za-z0-9][A-Za-z0-9.:-]*|\[[A-Fa-f0-9:]+\])$/.test(normalized.host)
        ) {
            throw new TypeError('host is invalid');
        }
        if (typeof normalized.user !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(normalized.user)) {
            throw new TypeError('user is invalid');
        }
        if (typeof normalized.keyPath !== 'string' || normalized.keyPath.includes('\0')) {
            throw new TypeError('keyPath is invalid');
        }
        if (normalized.keyPath === '~' || normalized.keyPath.startsWith('~/')) {
            normalized.keyPath = path.join(os.homedir(), normalized.keyPath.slice(2));
        }
        normalized.keyPath = path.resolve(normalized.keyPath);
    }

    if (
        typeof normalized.remotePath !== 'string'
        || !/^\/[A-Za-z0-9._/-]+$/.test(normalized.remotePath)
        || normalized.remotePath.includes('..')
    ) {
        throw new TypeError('remotePath must be a safe absolute path');
    }
    if (typeof normalized.pm2Name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(normalized.pm2Name)) {
        throw new TypeError('pm2Name is invalid');
    }

    return Object.freeze(normalized);
}

function createRemoteClient(config, { spawn = spawnSync } = {}) {
    const normalized = normalizeConfig(config);
    const destination = normalized.sshTarget || `${normalized.user}@${normalized.host}`;
    const sshArguments = [
        ...(normalized.keyPath ? ['-i', normalized.keyPath] : []),
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes',
        destination
    ];

    function execute(remoteCommand, { input } = {}) {
        if (
            typeof remoteCommand !== 'string'
            || remoteCommand === ''
            || remoteCommand.includes('\0')
            || remoteCommand.includes('\n')
            || remoteCommand.includes('\r')
        ) {
            throw new TypeError('remote command must be a fixed single-line command');
        }

        const result = spawn('ssh', [...sshArguments, remoteCommand], {
            encoding: 'utf8',
            input,
            maxBuffer: 10 * 1024 * 1024,
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        if (result.error) {
            throw new Error(`SSH 执行失败: ${result.error.message}`);
        }
        if (result.status !== 0) {
            const detail = (result.stderr || '').trim() || `exit ${result.status}`;
            throw new Error(`SSH 命令失败: ${detail}`);
        }
        return result.stdout || '';
    }

    function fetchData() {
        const content = execute(`cat -- ${normalized.remotePath}`);
        let parsed;
        try {
            parsed = JSON.parse(content);
        } catch (error) {
            throw new Error(`远程数据不是有效 JSON: ${error.message}`);
        }
        return validateDatabase(parsed, normalized.remotePath);
    }

    function saveData(data) {
        const validated = validateDatabase(data, 'admin update');
        const payload = `${JSON.stringify(validated, null, 2)}\n`;
        const target = normalized.remotePath;
        const service = normalized.pm2Name;
        const remoteCommand = [
            'set -eu;',
            `target=${target};`,
            `service=${service};`,
            'directory=${target%/*};',
            'umask 077;',
            'tmp=$(mktemp "$directory/.nextype-trust.XXXXXX");',
            'restart_needed=0;',
            'cleanup() { status=$?; trap - EXIT HUP INT TERM; rm -f "$tmp"; if [ "$restart_needed" -eq 1 ]; then pm2 restart "$service" >/dev/null 2>&1 || true; fi; exit "$status"; };',
            'trap cleanup EXIT HUP INT TERM;',
            'restart_needed=1;',
            'pm2 stop "$service" >/dev/null;',
            'cat > "$tmp";',
            'node -e \'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))\' "$tmp";',
            'if [ -e "$target" ]; then chmod --reference="$target" "$tmp" 2>/dev/null || chmod 600 "$tmp"; else chmod 600 "$tmp"; fi;',
            'mv -f "$tmp" "$target";',
            'pm2 restart "$service" >/dev/null;',
            'restart_needed=0;',
            'trap - EXIT HUP INT TERM'
        ].join(' ');
        execute(remoteCommand, { input: payload });
    }

    function runAdminCommand(commandName) {
        const remoteCommand = ADMIN_COMMANDS[commandName];
        if (!remoteCommand) {
            throw new TypeError('unknown admin command');
        }
        return execute(remoteCommand);
    }

    return Object.freeze({
        fetchData,
        runAdminCommand,
        saveData
    });
}

module.exports = {
    ADMIN_COMMANDS,
    createRemoteClient,
    normalizeConfig
};
