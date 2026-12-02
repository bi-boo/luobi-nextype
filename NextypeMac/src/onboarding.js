// 通过 tauri-bridge 提供的统一接口访问 Tauri API
const tauriInvoke = window.__TAURI__ ? window.__TAURI__.core.invoke : async () => {};
const getCurrentWindow = window.__TAURI__ ? window.__TAURI__.window.getCurrentWindow : () => ({ close: async () => {} });

let currentSlide = 0;
const totalSlides = 4;
const slidesContainer = document.getElementById('slides');
const nextBtn = document.getElementById('nextBtn');
const prevBtn = document.getElementById('prevBtn');
const nextBtnNav = document.getElementById('nextBtnNav');
const dots = document.querySelectorAll('.dot');
document.getElementById('recheckPermissionBtn')?.addEventListener('click', checkPermission);

// 下一步按钮逻辑
nextBtn.addEventListener('click', async () => {
    if (currentSlide < totalSlides - 1) {
        goToSlide(currentSlide + 1);
    } else {
        // 完成引导 - 关闭窗口
        try {
            await tauriInvoke('close_window', { label: 'onboarding' });
        } catch (e) {
            // 备用方案
            const win = getCurrentWindow();
            await win.close();
        }
    }
});

// 左箭头按钮
prevBtn.addEventListener('click', () => {
    if (currentSlide > 0) {
        goToSlide(currentSlide - 1);
    }
});

// 右箭头按钮
nextBtnNav.addEventListener('click', () => {
    if (currentSlide < totalSlides - 1) {
        goToSlide(currentSlide + 1);
    }
});

async function goToSlide(index) {
    currentSlide = index;
    slidesContainer.style.transform = `translateX(-${index * 100}%)`;

    // 更新圆点
    dots.forEach((dot, i) => {
        const isActive = i === index;
        dot.classList.toggle('active', isActive);
        dot.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });

    // 更新按钮文字
    if (index === totalSlides - 1) {
        nextBtn.textContent = '开始使用';
    } else {
        nextBtn.textContent = '下一步';
    }

    // 更新箭头按钮状态
    prevBtn.disabled = (index === 0);
    nextBtnNav.disabled = (index === totalSlides - 1);

    // 特殊逻辑
    if (index === 1) {
        // 第二页:权限页,主动触发权限请求
        checkPermission();
        // 同时触发系统权限弹窗
        await tauriInvoke('request_accessibility_permission');
    }

    // 第四页：请求二维码
    if (index === 3) {
        requestQrCode();
    }
}

// 权限检查
async function checkPermission() {
    try {
        const isTrusted = await tauriInvoke('has_accessibility_permission');
        updatePermissionUI(isTrusted);
    } catch (e) {
        console.error('检查权限失败:', e);
    }
}

function updatePermissionUI(isTrusted) {
    const icon = document.getElementById('permIcon');
    const text = document.getElementById('permText');

    if (isTrusted) {
        icon.className = 'status-icon success';
        text.textContent = '权限已获取 ✅';
    } else {
        icon.className = 'status-icon pending';
        text.textContent = '请在系统设置中授予权限';
        // 自动打开系统设置
        tauriInvoke('open_accessibility_settings');
    }
}

// 请求二维码
async function requestQrCode() {
    try {
        const result = await tauriInvoke('generate_pairing_code', { forceRandom: false });
        if (result.qrCodeUrl) {
            document.getElementById('qrImage').src = result.qrCodeUrl;
        }
    } catch (e) {
        console.error('生成二维码失败:', e);
    }
}

// 初始化
document.addEventListener('DOMContentLoaded', () => {
    // 初始状态检查
    setTimeout(checkPermission, 500);
});
