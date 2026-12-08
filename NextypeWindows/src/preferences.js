const invoke = window.__TAURI__.core.invoke;
const listen = window.__TAURI__.event.listen;
const ALLOWED_EXTERNAL_URLS = new Set([
    'https://github.com/bi-boo/luobi-nextype',
    'https://github.com/bi-boo/luobi-nextype/releases',
    'https://github.com/bi-boo/luobi-nextype/tree/main/NextypeApp',
    'mailto:hi.baozheng@gmail.com'
]);

function bindExternalLinks() {
    document.querySelectorAll('[data-external-url]').forEach(element => {
        element.addEventListener('click', () => openExternal(element.dataset.externalUrl));
    });
}

// 保存前一次配置，用于 saveConfig 时对比哪些值真正变化
let _lastSavedConfig = {};

let initialized = false;
async function startInitialization() {
    if (initialized) return;
    initialized = true;
    console.log('[Preferences] 页面逻辑开始初始化, 状态:', document.readyState);

    bindExternalLinks();
    // 执行核心逻辑
    initializePreferences();
}

// 立即检查 URL Hash (即使在脚本加载前也可能有用)
function checkHashNavigation() {
    const hash = window.location.hash.replace('#', '');
    if (hash) {
        console.log('[Preferences] 初始 Hash 导航:', hash);
        const button = document.querySelector(`.sidebar-item[data-tab="${hash}"]`);
        if (button) {
            // 如果尚未完全初始化，我们只记录意图
            window.__INITIAL_TAB__ = hash;
            // 尝试执行切换 (如果 DOM 已准备好)
            const items = document.querySelectorAll('.sidebar-item');
            if (items.length > 0) {
                button.click();
            }
        }
    }
}

// 保障机制：如果 DOM 已经就绪（例如在脚本加载前），立即执行
if (document.readyState === 'complete' || document.readyState === 'interactive') {
    checkHashNavigation();
    startInitialization();
} else {
    document.addEventListener('DOMContentLoaded', () => {
        checkHashNavigation();
        startInitialization();
    });
}

// 仅允许打开产品内预置的外部链接，避免将通用 shell 能力暴露给页面。
async function openExternal(url) {
    try {
        if (!ALLOWED_EXTERNAL_URLS.has(url)) {
            throw new Error('不允许打开未登记的外部链接');
        }
        await invoke('plugin:opener|open_url', { url, with: null });
    } catch (e) {
        console.error('打开链接失败:', e);
    }
}

function initializePreferences() {
    console.log('[Preferences] 正在绑定组件和加载配置...');

    // Parse device info
    function parseDeviceInfo(device) {
        return (device && typeof device.name === 'string' && device.name && device.name !== 'Unknown Device')
            ? device.name
            : 'Unknown Device';
    }

    // Tab Switching
    console.log('[Preferences] 找到的侧边栏项数量:', document.querySelectorAll('.sidebar-item').length);
    document.querySelectorAll('.sidebar-item').forEach(item => {
        item.addEventListener('click', () => {
            const tabId = item.dataset.tab;
            console.log('[Preferences] 切换到标签页:', tabId);

            document.querySelectorAll('.sidebar-item').forEach(i => i.classList.remove('active'));
            item.classList.add('active');

            document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
            const targetTab = document.getElementById(tabId);
            if (targetTab) {
                targetTab.classList.add('active');
                console.log('[Preferences] 已激活标签页:', tabId);
            } else {
                console.error('[Preferences] 未找到标签页元素:', tabId);
            }

            if (tabId === 'stats') loadStats();

            // 同步到 Hash，方便刷新或重新打开
            window.location.hash = tabId;

            // Auto generate pairing code when clicking the tab
            if (tabId === 'devices') {
                const pairingCode = document.getElementById('pairingCode');
                const btnRefreshCode = document.getElementById('btnRefreshCode');
                if (pairingCode && pairingCode.textContent.trim() === '------') {
                    requestPairingCode();
                    if (btnRefreshCode) {
                        btnRefreshCode.disabled = true;
                        btnRefreshCode.textContent = '生成中...';
                    }
                }
            }
        });
    });

    // Settings Elements
    const elements = {
        showMenuBarIcon: document.getElementById('showMenuBarIcon'),
        showDockIcon: document.getElementById('showDockIcon'),
        iconVisibilityWarning: document.getElementById('iconVisibilityWarning'),
        clearAfterPaste: document.getElementById('clearAfterPaste'),
        autoLaunch: document.getElementById('autoLaunch'),
        enableStats: document.getElementById('enableStats'),
        btnRefreshCode: document.getElementById('btnRefreshCode'),
        pairingSection: document.getElementById('pairingSection'),
        pairingCode: document.getElementById('pairingCode'),
        pairingTimer: document.getElementById('pairingTimer'),
        longpressAutoInsert: document.getElementById('longpressAutoInsert'),
        longpressAutoInsertDelay: document.getElementById('longpressAutoInsertDelay'),
    };

    let currentConfig = {};
    let pairingTimerInterval = null;

    // Debounce utility
    function debounce(func, wait) {
        let timeout;
        return function (...args) {
            const context = this;
            clearTimeout(timeout);
            timeout = setTimeout(() => func.apply(context, args), wait);
        };
    }

    // 检查图标可见性，确保至少保留一个
    function updateIconVisibilityWarning() {
        const bothHidden = !elements.showMenuBarIcon.checked && !elements.showDockIcon.checked;
        elements.iconVisibilityWarning.style.display = bothHidden ? 'block' : 'none';
        return bothHidden;
    }

    // 显示临时提示
    function showIconWarning() {
        elements.iconVisibilityWarning.style.display = 'block';
        // 2秒后自动隐藏
        setTimeout(() => {
            elements.iconVisibilityWarning.style.display = 'none';
        }, 2000);
    }

    // Unified Save Function
    async function saveConfig() {
        // 如果尚未加载配置，禁止覆盖保存
        if (!currentConfig || Object.keys(currentConfig).length === 0) {
            console.warn('[Preferences] 尚未加载初始配置，跳过保存');
            return;
        }

        const newConfig = {
            ...currentConfig,
            showMenuBarIcon: elements.showMenuBarIcon.checked,
            showDockIcon: elements.showDockIcon.checked,
            clearAfterPaste: elements.clearAfterPaste.checked,
            autoLaunch: elements.autoLaunch.checked,
            enableStats: elements.enableStats.checked,
            longpressAutoInsert: elements.longpressAutoInsert.checked,
            longpressAutoInsertDelay: parseInt(elements.longpressAutoInsertDelay.value) || 300,
        };

        // 获取保存前的旧配置，用于对比哪些值真正变化了
        const prevConfig = _lastSavedConfig || {};

        // 先保存配置
        await invoke('save_config', { config: newConfig });

        // 只在值真正变化时才调用系统设置命令
        // 避免无关开关切换时重复应用 ActivationPolicy 等导致窗口意外关闭
        try {
            if (newConfig.autoLaunch !== undefined && newConfig.autoLaunch !== prevConfig.autoLaunch) {
                await invoke('set_autostart_enabled', { enabled: newConfig.autoLaunch });
            }
            if (newConfig.showDockIcon !== undefined && newConfig.showDockIcon !== prevConfig.showDockIcon) {
                await invoke('set_dock_icon_visible', { visible: newConfig.showDockIcon });
            }
            if (newConfig.showMenuBarIcon !== undefined && newConfig.showMenuBarIcon !== prevConfig.showMenuBarIcon) {
                await invoke('set_menu_bar_icon_visible', { visible: newConfig.showMenuBarIcon });
            }
        } catch (e) {
            console.error('[Preferences] 系统设置应用异常:', e);
        }

        // 记录本次配置作为下次对比基准
        _lastSavedConfig = { ...newConfig };

        // 同步获取更新后的完整配置并加载
        const updatedConfig = await invoke('get_config');
        loadConfig(updatedConfig);
    }

    const debouncedSave = debounce(saveConfig, 500);

    // 菜单栏图标开关：当 Dock 图标已关闭时，阻止关闭菜单栏图标
    elements.showMenuBarIcon.addEventListener('change', (e) => {
        if (!e.target.checked && !elements.showDockIcon.checked) {
            // 阻止关闭，恢复开关状态
            e.target.checked = true;
            showIconWarning();
            return;
        }
        saveConfig();
    });

    // Dock 栏图标开关：当菜单栏图标已关闭时，阻止关闭 Dock 图标
    elements.showDockIcon.addEventListener('change', (e) => {
        if (!e.target.checked && !elements.showMenuBarIcon.checked) {
            // 阻止关闭，恢复开关状态
            e.target.checked = true;
            showIconWarning();
            return;
        }
        saveConfig();
    });

    elements.clearAfterPaste.addEventListener('change', saveConfig);

    // Stats Toggle
    function updateStatsVisibility() {
        const statsList = document.getElementById('statsList');
        const graphCard = document.getElementById('contributionGraphCard');
        const visible = elements.enableStats.checked;
        statsList.style.display = visible ? 'flex' : 'none';
        if (graphCard) graphCard.style.display = visible ? 'block' : 'none';
    }
    elements.enableStats.addEventListener('change', () => { updateStatsVisibility(); saveConfig(); });

    // Auto Launch
    elements.autoLaunch.addEventListener('change', saveConfig);

    // Auto Insert settings
    elements.longpressAutoInsert.addEventListener('change', saveConfig);
    elements.longpressAutoInsertDelay.addEventListener('change', saveConfig);

    // Accessibility Permission
    const accessibilityPermission = document.getElementById('accessibilityPermission');
    const accessibilitySwitch = document.getElementById('accessibilitySwitch');

    // Check permission status on load
    invoke('has_accessibility_permission').then(hasPermission => {
        accessibilitySwitch.checked = hasPermission;
    });

    // Click to open system settings
    accessibilityPermission.addEventListener('click', () => {
        console.log('[Preferences] 打开辅助功能设置');
        invoke('open_accessibility_settings');
    });

    // Check permission when window gains focus (lightweight, no polling)
    window.addEventListener('focus', () => {
        invoke('has_accessibility_permission').then(hasPermission => {
            accessibilitySwitch.checked = hasPermission;
        });
    });

    // Load Config - 提取为命名函数，供多处调用
    function loadConfig(config) {
        console.log('[调试] 加载配置, trustedDevices:', config.trustedDevices);
        currentConfig = config;
        elements.showMenuBarIcon.checked = config.showMenuBarIcon !== undefined ? config.showMenuBarIcon : true;
        elements.showDockIcon.checked = config.showDockIcon !== undefined ? config.showDockIcon : true;
        elements.clearAfterPaste.checked = config.clearAfterPaste !== undefined ? config.clearAfterPaste : false;
        elements.autoLaunch.checked = config.autoLaunch !== undefined ? config.autoLaunch : true;
        elements.enableStats.checked = config.enableStats !== undefined ? config.enableStats : true;
        elements.longpressAutoInsert.checked = config.longpressAutoInsert || false;
        elements.longpressAutoInsertDelay.value = config.longpressAutoInsertDelay || 300;
        updateStatsVisibility();
        updateIconVisibilityWarning();
        renderTrustedDevices(config.trustedDevices || []);
    }

    // 监听后端配置更新事件
    listen('config_updated', (e) => {
        loadConfig(e.payload);
    });

    // Render Trusted Devices
    function renderTrustedDevices(devices) {
        const container = document.getElementById('trustedDevicesContainer');
        container.replaceChildren();

        function appendEmptyState() {
            const empty = document.createElement('div');
            empty.className = 'setting-item';
            empty.style.justifyContent = 'center';
            empty.style.color = 'var(--text-tertiary)';
            empty.textContent = '暂无关联设备';
            container.appendChild(empty);
        }

        function createPhoneIcon(isIos) {
            const namespace = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(namespace, 'svg');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('aria-hidden', 'true');
            svg.style.width = '18px';
            svg.style.height = '18px';
            svg.style.marginRight = '10px';
            svg.style.flexShrink = '0';

            const outline = document.createElementNS(namespace, 'rect');
            outline.setAttribute('x', '5');
            outline.setAttribute('y', '2');
            outline.setAttribute('width', '14');
            outline.setAttribute('height', '20');
            outline.setAttribute('rx', isIos ? '3' : '2');
            outline.setAttribute('ry', isIos ? '3' : '2');
            outline.setAttribute('fill', 'none');
            outline.setAttribute('stroke', '#86868b');
            outline.setAttribute('stroke-width', '1.5');
            svg.appendChild(outline);

            const speaker = document.createElementNS(namespace, 'rect');
            speaker.setAttribute('x', '9');
            speaker.setAttribute('y', '4');
            speaker.setAttribute('width', '6');
            speaker.setAttribute('height', isIos ? '1.5' : '2');
            speaker.setAttribute('rx', isIos ? '0.75' : '1');
            speaker.setAttribute('fill', '#86868b');
            svg.appendChild(speaker);

            if (!isIos) {
                const home = document.createElementNS(namespace, 'circle');
                home.setAttribute('cx', '12');
                home.setAttribute('cy', '18');
                home.setAttribute('r', '1.2');
                home.setAttribute('fill', '#86868b');
                svg.appendChild(home);
            }
            return svg;
        }

        if (!Array.isArray(devices) || devices.length === 0) {
            appendEmptyState();
            return;
        }

        const fragment = document.createDocumentFragment();
        devices.forEach(device => {
            const name = typeof device === 'string' ? 'Unknown' : parseDeviceInfo(device);
            const id = typeof device === 'string' ? device : device?.id;
            if (typeof id !== 'string' || !id) return;

            const isIos = /iphone|ipad/i.test(name);
            const row = document.createElement('div');
            row.className = 'device-item';

            const info = document.createElement('div');
            info.className = 'device-info';
            info.style.display = 'flex';
            info.style.alignItems = 'center';
            info.appendChild(createPhoneIcon(isIos));

            const nameElement = document.createElement('div');
            nameElement.className = 'device-name';
            nameElement.textContent = name;
            info.appendChild(nameElement);

            const removeButton = document.createElement('button');
            removeButton.type = 'button';
            removeButton.className = 'btn';
            removeButton.style.color = 'var(--danger)';
            removeButton.textContent = '解除';
            removeButton.addEventListener('click', () => removeDevice(id));

            row.append(info, removeButton);
            fragment.appendChild(row);
        });
        container.appendChild(fragment);
        if (!container.hasChildNodes()) appendEmptyState();
    }

    async function removeDevice(id) {
        const device = (currentConfig?.trustedDevices || []).find(item => item?.id === id);
        const name = device ? parseDeviceInfo(device) : id;
        if (!confirm(`确定要解除与「${name}」的配对吗？\n\n确认后，双方需要重新输入配对码才能连接。`)) {
            return;
        }
        try {
            await invoke('relay_unpair_device', { deviceId: id });
        } catch (e) {
            console.error('[Preferences] 发送解除配对请求失败:', e);
            alert(`解除配对失败：${e}`);
        }
    }

    // Pairing Logic - 请求配对码的统一函数
    async function requestPairingCode(forceRandom = false) {
        try {
            const pairingResult = await invoke('generate_pairing_code', { forceRandom });
            handlePairingCode({
                code: pairingResult.code,
                expiresIn: pairingResult.expires_in || pairingResult.expiresIn || 60
            });
        } catch (e) {
            console.error('[Preferences] 生成配对码失败:', e);
            handlePairingCode({ code: '------', expiresIn: 0 });
        }
    }

    elements.btnRefreshCode.addEventListener('click', () => {
        requestPairingCode();
        elements.btnRefreshCode.disabled = true;
        elements.btnRefreshCode.textContent = '生成中...';
    });

    // 监听中继服务器注册的配对码（服务端推送）
    listen('relay:code_registered', (e) => {
        const payload = e.payload;
        handlePairingCode({
            code: payload.code || '------',
            expiresIn: payload.expiresIn || payload.expires_in || 60
        });
    });

    function handlePairingCode(payload) {
        const code = payload.code || '------';
        const expiresIn = payload.expiresIn || 60;

        elements.pairingCode.textContent = code;
        elements.btnRefreshCode.disabled = false;
        elements.btnRefreshCode.textContent = '刷新配对码';

        // Start Timer
        let timeLeft = expiresIn;
        if (pairingTimerInterval) clearInterval(pairingTimerInterval);

        elements.pairingTimer.textContent = `${timeLeft}秒后过期`;

        pairingTimerInterval = setInterval(() => {
            timeLeft--;
            elements.pairingTimer.textContent = `${timeLeft}秒后过期`;
            if (timeLeft <= 0) {
                clearInterval(pairingTimerInterval);
                elements.pairingTimer.textContent = '配对码已过期，请刷新';
                elements.pairingCode.textContent = '------';
            }
        }, 1000);
    }

    // 配对成功处理（UI 反馈 + 自动刷新）
    listen('relay:pairing_completed', async (e) => {
        const deviceName = e.payload.deviceName || (typeof e.payload === 'string' ? e.payload : 'Unknown Device');
        console.log('[Preferences] 收到配对成功通知:', deviceName);
        if (pairingTimerInterval) clearInterval(pairingTimerInterval);

        // UI反馈：显示成功提示
        elements.pairingCode.textContent = 'DONE';
        elements.pairingTimer.textContent = `已成功配对: ${deviceName}`;

        // 配对成功后自动重新生成配对码，保持配对区域可用
        setTimeout(() => {
            if (!elements.btnRefreshCode.disabled) {
                requestPairingCode();
            }
        }, 2000);

        // 强制刷新配置以更新设备列表
        const freshConfig = await invoke('get_config');
        loadConfig(freshConfig);
    });

    // 关于页面的按钮事件（通过 HTML inline onclick 调用全局 openExternal）



    // Stats
    async function loadStats() {
        try {
            const stats = await invoke('get_stats');
            updateStatsUI(stats);
        } catch (e) {
            console.error('[Preferences] 加载统计数据失败:', e);
        }
        await loadContributionGraph();
    }

    function updateStatsUI(stats) {
        document.getElementById('totalChars').textContent = (stats.totalChars || stats.total_chars || 0).toLocaleString();
        document.getElementById('totalPastes').textContent = (stats.totalPastes || stats.total_pastes || 0).toLocaleString();
        document.getElementById('todayChars').textContent = (stats.todayChars || stats.today_chars || 0).toLocaleString();
    }

    listen('stats_updated', (e) => {
        updateStatsUI(e.payload);
        loadContributionGraph();
    });

    // Contribution Graph
    async function loadContributionGraph() {
        const grid = document.getElementById('contributionGrid');
        if (!grid) return;
        try {
            const history = await invoke('get_daily_history', { days: 182 });
            renderContributionGraph(grid, history);
        } catch (e) {
            console.error('[Preferences] 加载贡献图失败:', e);
        }
    }

    function renderContributionGraph(grid, history) {
        grid.replaceChildren();

        const DAYS = 182; // 26 weeks
        const GAP = 3;
        const tooltip = document.getElementById('contribution-tooltip');

        // 计算起始日（今天往前 DAYS 天，并对齐到周一）
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const startRaw = new Date(today);
        startRaw.setDate(today.getDate() - DAYS + 1);
        const dow = startRaw.getDay();
        const offsetToMon = dow === 0 ? -6 : 1 - dow;
        const startDate = new Date(startRaw);
        startDate.setDate(startRaw.getDate() + offsetToMon);

        // 收集所有 pastes 值，用于四分位数计算
        const values = Object.values(history).map(r => r.pastes || 0).filter(v => v > 0);
        values.sort((a, b) => a - b);
        function quantile(arr, q) {
            if (!arr.length) return 1;
            const idx = Math.floor(arr.length * q);
            return arr[Math.min(idx, arr.length - 1)];
        }
        const q1 = quantile(values, 0.25);
        const q2 = quantile(values, 0.5);
        const q3 = quantile(values, 0.75);

        function getLevel(pastes) {
            if (!pastes || pastes === 0) return 0;
            if (pastes <= q1) return 1;
            if (pastes <= q2) return 2;
            if (pastes <= q3) return 3;
            return 4;
        }

        function formatDate(d) {
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        }

        const totalDays = Math.round((today - startDate) / 86400000) + 1;
        const totalCols = Math.ceil(totalDays / 7);

        // 动态计算格子大小，填满容器宽度
        const bodyEl = grid.closest('.contribution-graph-body');
        const labelsEl = bodyEl.querySelector('.contribution-day-labels');
        const availableWidth = bodyEl.offsetWidth - labelsEl.offsetWidth - 6;
        const cellSize = Math.max(10, Math.floor((availableWidth - (totalCols - 1) * GAP) / totalCols));

        grid.style.gridTemplateRows = `repeat(7, ${cellSize}px)`;
        grid.style.gap = `${GAP}px`;
        labelsEl.style.gridTemplateRows = `repeat(7, ${cellSize}px)`;
        labelsEl.style.gap = `${GAP}px`;

        for (let i = 0; i < totalDays; i++) {
            const d = new Date(startDate);
            d.setDate(startDate.getDate() + i);
            const dateStr = formatDate(d);
            const record = history[dateStr] || { chars: 0, pastes: 0 };
            const level = getLevel(record.pastes);
            const isFuture = d > today;

            const cell = document.createElement('div');
            cell.className = 'contribution-cell';
            cell.style.width = cellSize + 'px';
            cell.style.height = cellSize + 'px';
            if (!isFuture) {
                cell.setAttribute('data-level', level);
            }
            cell.setAttribute('data-date', dateStr);
            cell.setAttribute('data-pastes', record.pastes);
            cell.setAttribute('data-chars', record.chars);

            cell.addEventListener('mouseenter', (e) => {
                if (isFuture) return;
                const pastes = parseInt(cell.getAttribute('data-pastes')) || 0;
                const chars = parseInt(cell.getAttribute('data-chars')) || 0;
                const date = document.createElement('strong');
                date.textContent = dateStr;
                tooltip.replaceChildren(
                    date,
                    document.createElement('br'),
                    document.createTextNode(`同步 ${pastes} 次 · ${chars.toLocaleString()} 字`)
                );
                tooltip.style.display = 'block';
                positionTooltip(e);
            });
            cell.addEventListener('mousemove', positionTooltip);
            cell.addEventListener('mouseleave', () => {
                tooltip.style.display = 'none';
            });

            grid.appendChild(cell);
        }
    }

    function positionTooltip(e) {
        const tooltip = document.getElementById('contribution-tooltip');
        const offset = 12;
        let x = e.clientX + offset;
        let y = e.clientY - tooltip.offsetHeight - offset;
        if (x + tooltip.offsetWidth > window.innerWidth) x = e.clientX - tooltip.offsetWidth - offset;
        if (y < 0) y = e.clientY + offset;
        tooltip.style.left = x + 'px';
        tooltip.style.top = y + 'px';
    }

    // Version - 动态获取
    (async () => {
        try {
            const version = window.__APP_VERSION__ || await window.__TAURI__.core.invoke('get_app_version');
            document.getElementById('version').textContent = `版本 ${version}`;
        } catch (e) {
            document.getElementById('version').textContent = '版本 未知';
        }
    })();

    // 有新版本时把「检查更新」这一行改成提示；没有新版本或检查失败都保持原样，不弹窗
    (async () => {
        try {
            const info = await invoke('check_for_update');
            if (!info || !info.hasUpdate) return;
            const label = document.getElementById('updateLabel');
            label.textContent = `有新版本 ${info.latestVersion}，点击下载`;
            label.style.fontWeight = '600';
            label.style.color = 'var(--accent)';
        } catch (e) {
            console.warn('检查更新失败:', e);
        }
    })();

    // Tab Switching from Main Process
    listen('switch-tab', (e) => {
        const tabId = e.payload;
        console.log('[Preferences] 收到切换标签页请求:', tabId);
        const button = document.querySelector(`[data-tab="${tabId}"]`);
        if (button) {
            button.click();
        }
    });

    // 处理初始导航意图 (来自 Hash)
    if (window.__INITIAL_TAB__) {
        const initialButton = document.querySelector(`[data-tab="${window.__INITIAL_TAB__}"]`);
        if (initialButton) {
            console.log('[Preferences] 应用初始导航:', window.__INITIAL_TAB__);
            initialButton.click();
        }
    }

    // ------------------------------------------------------------
    // 核心握手：在所有监听器就绪后，主动请求初始数据
    // ------------------------------------------------------------
    console.log('[Preferences] 发起握手请求...');

    // 请求初始配置
    invoke('get_config').then(configData => {
        _lastSavedConfig = { ...configData };
        loadConfig(configData);
        window.__TAURI_HANDSHAKE_DONE__ = true;
        console.log('[Preferences] 握手已完成，UI 状态已锁定');
    });

    // 请求初始快捷键配置（3 个并行 invoke）
    Promise.all([
        invoke('get_registered_hotkeys'),
        invoke('get_tap_coordinates'),
        invoke('get_longpress_coordinates')
    ]).then(([hotkeys, tapCoordinates, longpressCoordinates]) => {
        loadHotkeysConfig({
            hotkeys: hotkeys || {},
            tapCoordinates: tapCoordinates || [],
            longpressCoordinates: longpressCoordinates || []
        });
    });

    // 请求初始统计数据
    invoke('get_stats').then(stats => {
        updateStatsUI(stats);
    }).catch(e => console.error('[Preferences] 加载统计数据失败:', e));

    // 请求初始贡献图数据
    loadContributionGraph();




    let currentRecordingInput = null;
    let currentModifiers = { fn: false, ctrl: false, alt: false, shift: false, meta: false };
    let currentMainKey = null;

    // 获取修饰键显示文本（macOS 风格符号）
    function getModifiersDisplay() {
        const parts = [];
        // Tauri 环境下使用 navigator.platform 检测
        const isMac = navigator.platform.toLowerCase().includes('mac');

        // macOS 标准顺序: Fn → Ctrl → Option → Shift → Command
        if (currentModifiers.fn) parts.push('Fn');
        if (currentModifiers.ctrl) parts.push(isMac ? '⌃' : 'Ctrl');
        if (currentModifiers.alt) parts.push(isMac ? '⌥' : 'Alt');
        if (currentModifiers.shift) parts.push(isMac ? '⇧' : 'Shift');
        if (currentModifiers.meta) parts.push(isMac ? '⌘' : 'Win');

        return parts.join(' ');
    }

    // 从 e.code 获取主键名称
    function getMainKeyFromCode(code) {
        if (!code) return null;

        // 忽略纯修饰键
        const modifierCodes = ['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
            'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight',
            'Fn', 'CapsLock'];
        if (modifierCodes.includes(code)) return null;

        // 单个字母键: KeyA -> A
        if (code.startsWith('Key')) return code.slice(3);

        // 数字键: Digit1 -> 1
        if (code.startsWith('Digit')) return code.slice(5);

        // 小键盘数字: Numpad1 -> Num1
        if (code.startsWith('Numpad')) return 'Num' + code.slice(6);

        // 功能键: F1-F24
        if (code.match(/^F\d+$/)) return code;

        // 特殊键映射
        const specialKeyMap = {
            'Space': '␣', 'Backspace': '⌫', 'Delete': '⌦', 'Enter': '↵', 'Tab': '⇥',
            'Escape': 'Esc', 'ArrowUp': '↑', 'ArrowDown': '↓', 'ArrowLeft': '←', 'ArrowRight': '→',
            'Home': 'Home', 'End': 'End', 'PageUp': 'PgUp', 'PageDown': 'PgDn', 'Insert': 'Ins',
            'Minus': '-', 'Equal': '=', 'BracketLeft': '[', 'BracketRight': ']',
            'Backslash': '\\', 'Semicolon': ';', 'Quote': "'", 'Comma': ',',
            'Period': '.', 'Slash': '/', 'Backquote': '`'
        };
        return specialKeyMap[code] || null;
    }

    // 生成 Electron accelerator 格式
    function buildAccelerator() {
        const parts = [];

        // 扩展格式：Fn 放在最前面
        if (currentModifiers.fn) parts.push('Fn');
        if (currentModifiers.ctrl) parts.push('Ctrl');
        if (currentModifiers.alt) parts.push('Alt');
        if (currentModifiers.shift) parts.push('Shift');
        if (currentModifiers.meta) parts.push('CommandOrControl');

        if (currentMainKey) {
            // 反向映射显示符号到 accelerator 键名
            const keyMap = {
                '␣': 'Space', '⌫': 'Backspace', '⌦': 'Delete', '↵': 'Enter', '⇥': 'Tab',
                '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right'
            };
            parts.push(keyMap[currentMainKey] || currentMainKey);
        }

        return parts.join('+');
    }

    // 检查是否有至少一个修饰键（包括 Fn）
    function hasAnyModifier() {
        return currentModifiers.fn || currentModifiers.ctrl || currentModifiers.alt || currentModifiers.shift || currentModifiers.meta;
    }

    // 更新输入框显示
    function updateDisplay(input) {
        const modifiersText = getModifiersDisplay();
        const mainKeyText = currentMainKey || '';

        if (modifiersText || mainKeyText) {
            input.value = modifiersText + (modifiersText && mainKeyText ? ' ' : '') + mainKeyText;
        } else {
            input.value = '请按下快捷键...';
        }
    }

    // 重置录入状态
    function resetRecordingState() {
        currentModifiers = { fn: false, ctrl: false, alt: false, shift: false, meta: false };
        currentMainKey = null;
    }

    // Setup hotkey input recording
    const hotkeyInputsArray = [
        { name: 'send', id: 'hotkeysSend' },
        { name: 'insert', id: 'hotkeysInsert' },
        { name: 'clear', id: 'hotkeysClear' },
        { name: 'tap', id: 'hotkeysTap' },
        { name: 'longpress', id: 'hotkeysLongpress' }
    ];

    // ---- 原生录入事件监听（全局只注册一次）----
    // recordingCompleted 标记：防止 blur 覆盖已完成的录入结果
    let recordingCompleted = false;

    // 监听原生录入完成（修饰键+主键 或 纯修饰键释放后）
    listen('hotkey-recorded', (e) => {
        if (!currentRecordingInput) return;
        const { accelerator, display } = e.payload;
        console.log('[Preferences] 原生录入完成:', accelerator, display);

        // 标记已完成，防止 blur 覆盖
        recordingCompleted = true;
        const recordingName = currentRecordingInput.name;

        // 更新显示（统一转为图形符号）
        currentRecordingInput.input.value = normalizeDisplay(display);
        currentRecordingInput.input.classList.remove('recording');

        // 先保存再清理（blur 会在 saveHotkeyConfig 之后检查 recordingCompleted）
        invoke('stop_hotkey_recording');
        saveHotkeyConfig(recordingName, accelerator);
        resetRecordingState();
        currentRecordingInput = null;

        // 移除焦点（延迟一帧，确保状态已更新）
        const inputEl = document.getElementById(hotkeyInputsArray.find(h => h.name === recordingName)?.id);
        if (inputEl) {
            setTimeout(() => inputEl.blur(), 0);
        }
    });

    // 监听原生实时修饰键变化（用户按下/释放修饰键时实时更新显示）
    listen('hotkey-recording-modifiers', (e) => {
        if (!currentRecordingInput) return;
        const { display } = e.payload;
        currentRecordingInput.input.value = display ? normalizeDisplay(display) : '请按下快捷键...';
    });

    hotkeyInputsArray.forEach(({ name, id }) => {
        const input = document.getElementById(id);
        if (!input) {
            console.warn(`[Preferences] 未找到快捷键输入框: ${id}`);
            return;
        }

        input.addEventListener('mousedown', (e) => {
            e.preventDefault();
            input.focus();
        });

        input.addEventListener('focus', () => {
            currentRecordingInput = { name, input };
            recordingCompleted = false;
            input.classList.add('recording');
            resetRecordingState();
            input.value = '请按下快捷键...';
            input.setSelectionRange(0, 0);

            // 启动原生按键录入（macOS 支持 Fn 键）
            invoke('start_hotkey_recording');
        });

        input.addEventListener('blur', () => {
            // 如果录入已通过原生事件完成，不需要再处理
            if (recordingCompleted) {
                recordingCompleted = false;
                return;
            }

            if (currentRecordingInput && currentRecordingInput.input === input) {
                input.classList.remove('recording');
                invoke('stop_hotkey_recording');

                // 恢复之前保存的值
                const savedValue = currentConfig.hotkeys?.[name];
                input.value = savedValue ? acceleratorToDisplay(savedValue) : '';

                resetRecordingState();
                currentRecordingInput = null;
            }
        });

        // Escape 清除快捷键（原生监听器会放行 Escape 给 JS）
        // 非 macOS 平台：保留完整 JS 录入逻辑作为 fallback
        input.addEventListener('keydown', (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (e.code === 'Escape') {
                recordingCompleted = true; // 防止 blur 覆盖
                input.value = '';
                input.classList.remove('recording');
                resetRecordingState();
                invoke('stop_hotkey_recording');
                saveHotkeyConfig(name, '');
                currentRecordingInput = null;
                input.blur();
                return;
            }

            // 非 macOS 平台 fallback：使用 JS keydown 录入
            const isMac = navigator.platform.toLowerCase().includes('mac');
            if (!isMac) {
                currentModifiers.ctrl = e.ctrlKey;
                currentModifiers.alt = e.altKey;
                currentModifiers.shift = e.shiftKey;
                currentModifiers.meta = e.metaKey;

                const mainKey = getMainKeyFromCode(e.code);
                if (mainKey) {
                    currentMainKey = mainKey;
                    if (hasAnyModifier()) {
                        recordingCompleted = true;
                        updateDisplay(input);
                        input.classList.remove('recording');
                        const accelerator = buildAccelerator();
                        saveHotkeyConfig(name, accelerator);
                        currentRecordingInput = null;
                        input.blur();
                        return;
                    }
                }
                updateDisplay(input);
            }
        });

        // 非 macOS keyup fallback
        input.addEventListener('keyup', (e) => {
            const isMac = navigator.platform.toLowerCase().includes('mac');
            if (isMac) return;
            if (!currentRecordingInput || currentRecordingInput.input !== input) return;

            currentModifiers.ctrl = e.ctrlKey;
            currentModifiers.alt = e.altKey;
            currentModifiers.shift = e.shiftKey;
            currentModifiers.meta = e.metaKey;
            updateDisplay(input);
        });
    });

    // 按键名 → 图形符号映射表
    const KEY_SYMBOLS = {
        'Return': '↩', 'Enter': '↩',
        'Delete': '⌫', 'Backspace': '⌫',
        'ForwardDelete': '⌦',
        'Tab': '⇥',
        'Escape': '⎋', 'Esc': '⎋',
        'Up': '↑', 'Down': '↓', 'Left': '←', 'Right': '→',
        'Home': '↖', 'End': '↘',
        'PageUp': '⇞', 'PageDown': '⇟',
        'CapsLock': '⇪',
        'Space': '␣',
    };

    // 将单个 token 转换为显示符号（修饰键 + 普通键）
    function tokenToSymbol(token) {
        const isMac = navigator.platform.toLowerCase().includes('mac');
        const modMap = {
            'CommandOrControl': isMac ? '⌘' : 'Ctrl',
            'Command': '⌘', 'Cmd': '⌘',
            'Ctrl': isMac ? '⌃' : 'Ctrl', 'Control': isMac ? '⌃' : 'Ctrl',
            'Alt': isMac ? '⌥' : 'Alt', 'Option': '⌥',
            'Shift': isMac ? '⇧' : 'Shift',
            'Fn': 'Fn',
        };
        return modMap[token] ?? KEY_SYMBOLS[token] ?? token;
    }

    // Convert accelerator string (e.g. "Fn+Return") to display string (e.g. "Fn ↩")
    function acceleratorToDisplay(accelerator) {
        if (!accelerator) return '';
        return accelerator.split('+').map(tokenToSymbol).join(' ');
    }

    // 对原生 display 字符串也做符号统一（将英文按键名替换为图形符号）
    function normalizeDisplay(display) {
        if (!display) return '';
        return Object.entries(KEY_SYMBOLS).reduce(
            (str, [name, sym]) => str.replace(new RegExp(`\\b${name}\\b`, 'g'), sym),
            display
        );
    }

    // Save single hotkey
    function saveHotkeyConfig(name, accelerator) {
        if (!currentConfig.hotkeys) currentConfig.hotkeys = {};
        currentConfig.hotkeys[name] = accelerator;
        invoke('register_hotkey', { action: name, accelerator }).catch(e => {
            console.error('[Preferences] 快捷键注册失败:', e);
        });
    }

    // Setup clear buttons
    document.querySelectorAll('.hotkey-clear-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const inputId = btn.dataset.for;
            const input = document.getElementById(inputId);
            if (input) {
                input.value = '';
                // Map input ID to config name (hotkeysSend -> send)
                const name = inputId.replace('hotkeys', '').toLowerCase();
                saveHotkeyConfig(name, '');
            }
        });
    });

    // --- 动态坐标配置逻辑 ---
    let tapScreenConfigs = [];
    let longpressScreenConfigs = [];

    function getDeviceNameByClientId(clientId) {
        if (!clientId || !currentConfig.trustedDevices) return null;
        const device = currentConfig.trustedDevices.find(d => d.id === clientId);
        return device ? device.name : null;
    }

    function renderScreenConfigList(configs, containerId, tipId, saveFunc) {
        const container = document.getElementById(containerId);
        const tip = document.getElementById(tipId);
        container.replaceChildren();

        if (configs.length === 0) {
            tip.style.display = 'block';
            return;
        }
        tip.style.display = 'none';

        configs.forEach((config, index) => {
            const row = document.createElement('div');
            const isIos = config.platform === 'ios';
            const settingItem = document.createElement('div');
            settingItem.className = 'setting-item';
            settingItem.style.cssText = 'padding: 12px 16px; align-items: center;';
            const summaryWrapper = document.createElement('div');
            summaryWrapper.style.cssText = 'flex: 1; overflow: hidden; margin-right: 12px;';
            const summary = document.createElement('div');
            summary.className = 'screen-config-summary';
            summary.style.cssText = 'font-size: 13px; color: var(--text-primary); white-space: nowrap;';
            const controls = document.createElement('div');
            controls.className = 'screen-config-controls';
            controls.style.cssText = 'display: flex; align-items: center; gap: 12px;';
            summaryWrapper.appendChild(summary);
            settingItem.append(summaryWrapper, controls);
            row.appendChild(settingItem);

            summary.append(document.createTextNode(`屏幕尺寸 ${config.width ?? ''} × ${config.height ?? ''}`));
            if (config.clientId) {
                const device = document.createElement('span');
                device.style.color = 'var(--text-secondary)';
                device.textContent = ` · ${getDeviceNameByClientId(config.clientId) || ''}`;
                summary.appendChild(device);
            }

            if (isIos) {
                const unsupported = document.createElement('span');
                unsupported.style.fontSize = '11px';
                unsupported.style.color = 'var(--text-secondary)';
                unsupported.textContent = 'iOS 设备不支持模拟点击';
                controls.appendChild(unsupported);
            } else {
                const coordinateLabel = document.createElement('span');
                coordinateLabel.style.cssText = 'font-size: 12px; color: var(--text-secondary);';
                coordinateLabel.textContent = '点击坐标';
                const coordinateGroup = document.createElement('div');
                coordinateGroup.style.cssText = 'display: flex; gap: 8px; align-items: center;';
                ['X', 'Y'].forEach((axis) => {
                    const axisGroup = document.createElement('div');
                    axisGroup.style.cssText = 'display: flex; gap: 4px; align-items: center;';
                    const axisLabel = document.createElement('span');
                    axisLabel.style.cssText = 'color: var(--text-secondary); font-size: 12px;';
                    axisLabel.textContent = axis;
                    const input = document.createElement('input');
                    input.type = 'number';
                    input.className = axis === 'X' ? 'screen-x-input' : 'screen-y-input';
                    input.style.cssText = 'width: 55px; text-align: center;';
                    input.placeholder = axis;
                    axisGroup.append(axisLabel, input);
                    coordinateGroup.appendChild(axisGroup);
                });
                const deleteButton = document.createElement('button');
                deleteButton.type = 'button';
                deleteButton.className = 'hotkey-clear-btn delete-config-btn';
                deleteButton.title = '删除该配置';
                deleteButton.textContent = '✕';
                controls.append(coordinateLabel, coordinateGroup, deleteButton);
                row.querySelector('.screen-x-input').value = config.x || '';
                row.querySelector('.screen-y-input').value = config.y || '';
            }

            row.querySelector('.screen-x-input')?.addEventListener('change', (e) => {
                configs[index].x = parseInt(e.target.value) || 0;
                saveFunc();
            });
            row.querySelector('.screen-y-input')?.addEventListener('change', (e) => {
                configs[index].y = parseInt(e.target.value) || 0;
                saveFunc();
            });
            row.querySelector('.delete-config-btn')?.addEventListener('click', () => {
                if (confirm(`确定要删除尺寸 "${config.width}x${config.height}" 的配置吗？`)) {
                    configs.splice(index, 1);
                    renderScreenConfigList(configs, containerId, tipId, saveFunc);
                    saveFunc();
                }
            });

            container.appendChild(row);
        });
    }

    function renderTapScreenConfigs() {
        renderScreenConfigList(tapScreenConfigs, 'tapScreenConfigsContainer', 'noTapScreenConfigTip', saveTapCoordinatesConfig);
    }

    function renderLongpressScreenConfigs() {
        renderScreenConfigList(longpressScreenConfigs, 'longpressScreenConfigsContainer', 'noLongpressScreenConfigTip', saveLongpressCoordinatesConfig);
    }

    function saveTapCoordinatesConfig() {
        invoke('save_tap_coordinates', { coordinates: tapScreenConfigs });
    }

    function saveLongpressCoordinatesConfig() {
        invoke('save_longpress_coordinates', { coordinates: longpressScreenConfigs });
    }

    // 加载快捷键配置 - 提取为命名函数，供握手时直接调用
    function loadHotkeysConfig(config) {
        console.log('[Preferences] 加载 hotkeys 配置:', config);
        if (config && config.hotkeys) {
            Object.entries(config.hotkeys).forEach(([name, accelerator]) => {
                const inputId = 'hotkeys' + name.charAt(0).toUpperCase() + name.slice(1);
                const input = document.getElementById(inputId);
                if (input) {
                    input.value = acceleratorToDisplay(accelerator);
                }
            });
        }

        // 处理点击坐标列表
        if (config && config.tapCoordinates) {
            if (Array.isArray(config.tapCoordinates)) {
                tapScreenConfigs = config.tapCoordinates;
            } else if (typeof config.tapCoordinates === 'object') {
                tapScreenConfigs = [];
                if (config.tapCoordinates.folded) {
                    tapScreenConfigs.push({ ...config.tapCoordinates.folded, name: '折叠模式' });
                }
                if (config.tapCoordinates.unfolded) {
                    tapScreenConfigs.push({ ...config.tapCoordinates.unfolded, name: '展开模式' });
                }
            }
            renderTapScreenConfigs();
        }

        // 处理长按坐标列表
        if (config && config.longpressCoordinates) {
            if (Array.isArray(config.longpressCoordinates)) {
                longpressScreenConfigs = config.longpressCoordinates;
            } else if (typeof config.longpressCoordinates === 'object') {
                longpressScreenConfigs = [];
                if (config.longpressCoordinates.folded) {
                    longpressScreenConfigs.push({ ...config.longpressCoordinates.folded, name: '折叠模式' });
                }
                if (config.longpressCoordinates.unfolded) {
                    longpressScreenConfigs.push({ ...config.longpressCoordinates.unfolded, name: '展开模式' });
                }
            }
            renderLongpressScreenConfigs();
        }
    }

    // 监听设备屏幕参数上报，自动捕获新尺寸
    listen('device_screen_info', (e) => {
        const { clientId, width, height, platform } = e.payload;
        if (!width || !height) return;

        // 自动判断默认名称
        let defaultName = `尺寸 ${width}x${height}`;
        const ratio = width / height;
        if (ratio < 0.6) defaultName = "手机(折叠)";
        else if (ratio > 0.8 && ratio < 1.2) defaultName = "手机(展开)";
        else if (ratio > 1.5) defaultName = "手机(横屏)";

        const defaultEntry = {
            name: defaultName,
            width: width,
            height: height,
            x: Math.round(width / 2),
            y: Math.round(height * 0.9),
            clientId: clientId,
            platform: platform || ''
        };

        // 点击坐标：检查是否已存在该尺寸
        const tapExists = tapScreenConfigs.find(c => c.width === width && c.height === height);
        if (!tapExists) {
            console.log(`📱 [点击] 捕获到新屏幕尺寸: ${width}x${height}`);
            tapScreenConfigs.push({ ...defaultEntry });
            renderTapScreenConfigs();
            saveTapCoordinatesConfig();
        } else {
            // 每次设备上报时，强制刷新 clientId 和 platform（确保 iOS 置灰逻辑正确）
            let changed = false;
            if (clientId && tapExists.clientId !== clientId) { tapExists.clientId = clientId; changed = true; }
            if (platform && tapExists.platform !== platform) { tapExists.platform = platform; changed = true; }
            if (changed) { renderTapScreenConfigs(); saveTapCoordinatesConfig(); }
        }

        // 长按坐标：检查是否已存在该尺寸
        const longpressExists = longpressScreenConfigs.find(c => c.width === width && c.height === height);
        if (!longpressExists) {
            console.log(`📱 [长按] 捕获到新屏幕尺寸: ${width}x${height}`);
            longpressScreenConfigs.push({ ...defaultEntry });
            renderLongpressScreenConfigs();
            saveLongpressCoordinatesConfig();
        } else {
            let changed = false;
            if (clientId && longpressExists.clientId !== clientId) { longpressExists.clientId = clientId; changed = true; }
            if (platform && longpressExists.platform !== platform) { longpressExists.platform = platform; changed = true; }
            if (changed) { renderLongpressScreenConfigs(); saveLongpressCoordinatesConfig(); }
        }
    });

    // ------------------------------------------------------------
    // 全局事件监听器（从 bridge 底部搬入）
    // ------------------------------------------------------------

    // 设备上线时刷新配置（更新信任列表和在线状态到 UI）
    listen('relay:client_online', async (e) => {
        console.log('[Preferences] 设备上线:', e.payload);
        try {
            const updatedConfig = await invoke('get_config');
            loadConfig(updatedConfig);
        } catch (err) {
            console.error('[Preferences] 刷新配置失败:', err);
        }
    });

    // 设备离线事件
    listen('relay:client_offline', (e) => {
        console.log('[Preferences] 设备离线:', e.payload);
    });

    // 配对码冲突，自动重新生成（forceRandom: true）
    listen('relay:code_conflict', async (e) => {
        console.warn('[Preferences] 配对码冲突:', e.payload, '，正在自动重新生成...');
        requestPairingCode(true);
    });

    // 配对码与创建它的 WebSocket 绑定，重连后必须换新码。
    listen('relay:pairing_invalidated', () => {
        if (pairingTimerInterval) clearInterval(pairingTimerInterval);
        elements.pairingCode.textContent = '------';
        elements.pairingTimer.textContent = '连接已变化，正在生成新配对码…';
        if (document.getElementById('devices')?.classList.contains('active')) {
            requestPairingCode(true);
        }
    });

    listen('relay:pairing_failed', (e) => {
        if (pairingTimerInterval) clearInterval(pairingTimerInterval);
        elements.pairingCode.textContent = '------';
        elements.pairingTimer.textContent = '配对信息保存失败，请重试';
        alert(e.payload?.message || '配对信息保存失败，请重试');
    });

    listen('relay:terminal_error', (e) => {
        const payload = e.payload || {};
        const detail = ['AUTH_FAILED', 'INVALID_REGISTRATION'].includes(payload.code)
            ? '设备身份验证失败，已停止自动重连。请检查配置后手动重连。'
            : '当前客户端与中继协议不兼容，已停止自动重连。请安装最新版本。';
        alert(`${detail}\n\n${payload.message || ''}`);
    });

    // 后端已在服务端确认后原子清理，config_updated 会刷新列表。
    listen('relay:device_unpaired', (e) => {
        console.log('[Preferences] 收到远端解除配对通知:', e.payload);
    });

} // 结束 initializePreferences 函数
