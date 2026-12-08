#!/bin/bash
# 真实 iOS App 的端到端测试：模拟器里的 App ↔ 本地中继 ↔ 脚本电脑端。
# 用法：bash test/e2e-app/run-ios.sh
# 依赖：Xcode、Node 22+、Maestro（~/.maestro/bin/maestro）。
# 模拟器版 App 固定连接 ws://localhost:8444，运行期间该端口不能被占用。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/test/e2e-app"
SIM_NAME="${NEXTYPE_E2E_SIMULATOR:-Nextype-E2E}"
DERIVED_DATA="$ROOT/NextypeApp/build/e2e"
CONTROL="http://127.0.0.1:8445"
BUNDLE_ID="com.nextype.app"
export PATH="$PATH:$HOME/.maestro/bin"

step() { printf '\n▶ %s\n' "$1"; }

find_simulator() {
    xcrun simctl list devices available -j | python3 -c '
import json, sys
name = sys.argv[1]
for devices in json.load(sys.stdin)["devices"].values():
    for device in devices:
        if device["name"] == name:
            print(device["udid"]); sys.exit(0)
' "$SIM_NAME"
}

step "准备模拟器 $SIM_NAME"
UDID="$(find_simulator)"
if [ -z "$UDID" ]; then
    # 取支持普通 iPhone Pro 机型的最新系统；个别系统版本只支持特殊机型
    read -r RUNTIME DEVICE_TYPE < <(xcrun simctl list runtimes -j | python3 -c '
import json, re, sys
runtimes = [r for r in json.load(sys.stdin)["runtimes"] if r["platform"] == "iOS" and r["isAvailable"]]
for runtime in sorted(runtimes, key=lambda r: [int(p) for p in r["version"].split(".")], reverse=True):
    pros = [d for d in runtime["supportedDeviceTypes"] if re.fullmatch(r"iPhone \d+ Pro", d["name"])]
    if pros:
        newest = max(pros, key=lambda d: int(d["name"].split()[1]))
        print(runtime["identifier"], newest["identifier"]); break
')
    [ -n "${RUNTIME:-}" ] || { echo "❌ 没有可用的 iOS 模拟器系统" >&2; exit 1; }
    UDID="$(xcrun simctl create "$SIM_NAME" "$DEVICE_TYPE" "$RUNTIME")"
fi
xcrun simctl bootstatus "$UDID" -b >/dev/null

step "构建模拟器版 App"
xcodebuild -project "$ROOT/NextypeApp/NextypeApp.xcodeproj" -scheme NextypeApp \
    -configuration Debug -destination "id=$UDID" -derivedDataPath "$DERIVED_DATA" \
    build -quiet 2>&1 | grep -v "IDERunDestination" || true
# 不能关闭代码签名：没有签名的 App 在模拟器里无权访问钥匙串，生成不了设备身份

step "安装到干净状态"
xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
# 设备身份和配对密钥存在钥匙串里，卸载 App 不会清除
xcrun simctl keychain "$UDID" reset
xcrun simctl install "$UDID" "$DERIVED_DATA/Build/Products/Debug-iphonesimulator/NextypeApp.app"

step "启动本地中继与脚本电脑端"
node "$HERE/stub-desktop.js" 8444 8445 &
STUB_PID=$!
trap 'kill "$STUB_PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
    curl -sf "$CONTROL/state" >/dev/null && break
    sleep 0.1
done
curl -sf "$CONTROL/state" >/dev/null || { echo "❌ 本地测试环境未就绪" >&2; exit 1; }

control() { curl -sf -X POST "$CONTROL/$1" >/dev/null; }
flow() {
    step "$1"
    maestro --device "$UDID" test "$HERE/ios-flows/$1.yaml"
}
# 断言脚本电脑端收到过这条内容和动作
expect_received() {
    curl -sf "$CONTROL/state" | python3 -c '
import json, sys
content, action = sys.argv[1], sys.argv[2]
received = json.load(sys.stdin)["received"]
if {"content": content, "action": action} not in received:
    print(f"❌ 电脑端没有收到「{content}」({action})，实际收到: {received}", file=sys.stderr)
    sys.exit(1)
print(f"✓ 电脑端收到「{content}」({action})")
' "$1" "$2"
}

# 断言脚本电脑端没有收到过这条内容
expect_not_received() {
    curl -sf "$CONTROL/state" | python3 -c '
import json, sys
content = sys.argv[1]
if any(item["content"] == content for item in json.load(sys.stdin)["received"]):
    print(f"❌ 电脑端不应收到「{content}」", file=sys.stderr)
    sys.exit(1)
print(f"✓ 电脑端没有收到「{content}」")
' "$1"
}

control "offer?code=482913"
flow "01_配对"

flow "02_发送成功"
expect_received "端到端发送" "paste-enter"

control "mode?value=fail"
flow "03_失败回执"
expect_received "失败用例" "paste"
control "mode?value=ack"

flow "04_草稿恢复"

control "offline"
flow "05_电脑离线"
control "online"
flow "06_电脑恢复后发送"
expect_received "离线用例" "paste-enter"

flow "07_上滑松手不触发"
expect_not_received "上滑用例"

# 中继停机 20 秒再恢复；App 期间一直在重连，恢复后应自己连回
control "relay-down"
sleep 20
control "relay-up"
flow "08_中继重启后恢复"
expect_received "上滑用例，中继恢复" "paste-enter"

printf '\n✅ iOS 端到端测试全部通过\n'
