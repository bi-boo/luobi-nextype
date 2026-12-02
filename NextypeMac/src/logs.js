const invoke = window.__TAURI__.core.invoke;
const listen = window.__TAURI__.event.listen;
var currentLogs = [];

if (typeof invoke === 'function' && typeof listen === 'function') {
    init();
} else {
    setEmptyState('Tauri API 未就绪');
}

async function init() {
    try {
        await loadLogs();
    } catch (e) {
        console.error('[Logs] 初始化失败:', e);
        setEmptyState('加载失败: ' + (e.message || String(e)));
    }

    var _unlisten = await listen('new_log_entry', (event) => {
        var logEntry = event.payload;
        currentLogs.push(logEntry);
        if (currentLogs.length > 1000) {
            currentLogs.shift();
        }
        renderLogs();
    });

    window.addEventListener('beforeunload', function() {
        if (_unlisten) _unlisten();
    });

    document.getElementById('refreshBtn').addEventListener('click', loadLogs);
    document.getElementById('exportBtn').addEventListener('click', exportLogs);
    document.getElementById('clearBtn').addEventListener('click', clearLogs);
}

async function loadLogs() {
    try {
        var logs = await invoke('get_logs');
        currentLogs = logs || [];
        renderLogs();
    } catch (e) {
        console.error('[Logs] 加载日志失败:', e);
        setEmptyState('加载失败: ' + String(e));
    }
}

function setEmptyState(message) {
    var empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = message;
    document.getElementById('logContainer').replaceChildren(empty);
}

function renderLogs() {
    var container = document.getElementById('logContainer');
    document.getElementById('totalCount').textContent = currentLogs.length;

    if (currentLogs.length === 0) {
        setEmptyState('暂无日志');
        return;
    }

    var fragment = document.createDocumentFragment();
    currentLogs.forEach(function(log) {
        var timestamp = formatTimestamp(log.timestamp);
        var parsed = parseMessage(log.message);
        var level = ['debug', 'info', 'warn', 'error'].includes(String(log.level).toLowerCase())
            ? String(log.level).toLowerCase()
            : 'info';
        var entry = document.createElement('div');
        entry.classList.add('log-entry', 'level-' + level);
        entry.setAttribute('role', 'row');

        [
            ['log-timestamp', timestamp],
            ['log-level', String(log.level || '-')],
            ['log-context', parsed.type],
            ['log-message', parsed.message]
        ].forEach(function(item, index) {
            var cell = document.createElement('div');
            cell.className = item[0];
            if (index === 2 && parsed.typeClass) cell.classList.add(parsed.typeClass);
            cell.textContent = item[1];
            entry.appendChild(cell);
        });
        fragment.appendChild(entry);
    });

    container.replaceChildren(fragment);
    container.scrollTop = container.scrollHeight;
}

function formatTimestamp(timestamp) {
    if (!timestamp) return '-';
    var parts = timestamp.split(' ');
    return parts.length === 2 ? parts[1] : timestamp;
}

function parseMessage(fullMessage) {
    if (!fullMessage) return { type: '-', message: '', typeClass: '' };

    var match = fullMessage.match(/^\[(.*?)\] (.*)$/);
    if (match) {
        var type = match[1];
        var message = match[2];
        var typeClass = '';
        if (type === '本地' || type === '本地处理') typeClass = 'context-local';
        else if (type === '消息' || type === '内容同步') typeClass = 'context-message';
        return { type: '[' + type + ']', message: message, typeClass: typeClass };
    }
    return { type: '-', message: fullMessage, typeClass: '' };
}

async function exportLogs() {
    try {
        var content = currentLogs.map(function(log) {
            return log.timestamp + ' [' + log.level + '] ' + log.message;
        }).join('\n');

        try {
            var dialogModule = window.__TAURI_PLUGIN_DIALOG__ ||
                (window.__TAURI__ ? window.__TAURI__.dialog : null) || {};
            if (dialogModule.save) {
                var filePath = await dialogModule.save({
                    defaultPath: 'nextype-logs.txt',
                    filters: [{ name: 'Text', extensions: ['txt'] }]
                });
                if (filePath) {
                    await invoke('write_file', { path: filePath, content: content });
                    alert('日志已导出');
                    return;
                }
                return;
            }
        } catch (dialogErr) {
            console.warn('Dialog API 不可用，使用剪贴板导出:', dialogErr);
        }

        await navigator.clipboard.writeText(content);
        alert('日志已复制到剪贴板');
    } catch (e) {
        console.error('导出日志失败:', e);
        alert('导出失败: ' + (e.message || String(e)));
    }
}

async function clearLogs() {
    if (confirm('确定要清空所有日志吗？')) {
        try {
            await invoke('clear_logs');
            currentLogs = [];
            renderLogs();
        } catch (e) {
            console.error('清空日志失败:', e);
            alert('清空失败: ' + (e.message || String(e)));
        }
    }
}
