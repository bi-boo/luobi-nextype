# 落笔 Nextype — 官方网站

产品介绍页，驱动用户下载各平台客户端。

## 技术栈

- 纯 HTML + CSS，无 JS 框架依赖
- 响应式设计，移动端适配

## 本地开发

直接用浏览器打开 `index.html`，或使用任意静态文件服务器：

```bash
cd website
python3 -m http.server 8080
# 访问 http://localhost:8080
```

## App Store 入口

iOS 入口只接受 `https://apps.apple.com/.../id...` 官方链接。将已上架应用的真实链接写入 `app-store.json`，再生成首页：

```bash
node ../scripts/sync-app-store-link.js sync
node ../scripts/sync-app-store-link.js check
```

`appStoreUrl` 留空时，首页的 iPhone 入口指向 GitHub 上的 `NextypeApp/` 源码目录，显示「源码自行构建」，不会生成 IPA 下载入口。Windows 入口指向最新 GitHub Release，安装包未做代码签名。

## 部署

```bash
# 优先使用 ~/.ssh/config 中已验证的别名
export NEXTYPE_SSH_TARGET="nextype"
export NEXTYPE_DEPLOY_COMMIT="$(git rev-parse HEAD)"

# 执行部署
bash deploy.sh
```

部署前会校验工作区干净、当前分支为 `main`、`HEAD` 与最新
`origin/main` 及 `NEXTYPE_DEPLOY_COMMIT` 完全一致，并通过四端版本合约。切换后会使用防缓存公网请求核对
`version.json` 中的版本、最低版本和构建号，并确认页面不再包含「敬请期待」或 `coming soon`；失败时自动回滚。

## 许可证

[AGPL-3.0](../LICENSE)
