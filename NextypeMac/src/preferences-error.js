// 深度调试：全局错误捕获
window.onerror = function (message, source, lineno, colno, error) {
    console.error('[Preferences-Global-Error]', { message, source, lineno, colno, error });
    // 如果是严重错误，弹出提示，方便用户反馈
    // alert('页面加载出错: ' + message);
};
