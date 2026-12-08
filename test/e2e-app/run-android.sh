#!/bin/bash
# 真实 Android App 的端到端测试：模拟器里的 App ↔ 本地中继 ↔ 脚本电脑端。
# 用法：bash test/e2e-app/run-android.sh
# 依赖：Android SDK（ANDROID_HOME）、一台 Android 模拟器（AVD）、JDK 17、Node 22+、Maestro。
# 调试包通过 -PnextypeE2eRelayUrl 连 ws://10.0.2.2:8444（模拟器访问宿主机的地址），
# 运行期间本机 8444 和 8445 端口不能被占用。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/test/e2e-app"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
AVD_NAME="${NEXTYPE_E2E_AVD:-}"
CONTROL="http://127.0.0.1:8445"
APP_ID="com.nextype.app"
export PATH="$PATH:$HOME/.maestro/bin:$SDK/platform-tools"

step() { printf '\n▶ %s\n' "$1"; }

if [ -z "${JAVA_HOME:-}" ]; then
    for candidate in \
        "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" \
        "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
        "$(/usr/libexec/java_home -v 17 2>/dev/null || true)"; do
        if [ -n "$candidate" ] && [ -x "$candidate/bin/java" ]; then
            export JAVA_HOME="$candidate"
            break
        fi
    done
fi
[ -n "${JAVA_HOME:-}" ] || { echo "❌ 找不到 JDK 17，请设置 JAVA_HOME" >&2; exit 1; }

running_emulator() { adb devices | awk '$1 ~ /^emulator-/ && $2 == "device" { print $1; exit }'; }

step "准备 Android 模拟器"
SERIAL="$(running_emulator)"
EMULATOR_PID=""
if [ -z "$SERIAL" ]; then
    [ -n "$AVD_NAME" ] || AVD_NAME="$("$SDK/emulator/emulator" -list-avds | grep -v '^INFO' | head -1)"
    [ -n "$AVD_NAME" ] || { echo "❌ 没有可用的 Android 模拟器，请先在 Android Studio 里创建一台" >&2; exit 1; }
    "$SDK/emulator/emulator" -avd "$AVD_NAME" -no-snapshot-save -no-boot-anim -no-audio >/dev/null 2>&1 &
    EMULATOR_PID=$!
    for _ in $(seq 1 120); do
        SERIAL="$(running_emulator)"
        [ -n "$SERIAL" ] && break
        sleep 1
    done
    [ -n "$SERIAL" ] || { echo "❌ 模拟器未能启动" >&2; exit 1; }
fi
adb -s "$SERIAL" wait-for-device
adb -s "$SERIAL" shell 'while [ "$(getprop sys.boot_completed)" != "1" ]; do sleep 1; done'

STUB_PID=""
cleanup() {
    [ -n "$STUB_PID" ] && kill "$STUB_PID" 2>/dev/null || true
    adb -s "$SERIAL" shell svc wifi enable >/dev/null 2>&1 || true
    # 只关闭本脚本自己启动的模拟器
    [ -n "$EMULATOR_PID" ] && adb -s "$SERIAL" emu kill >/dev/null 2>&1 || true
}
trap cleanup EXIT

step "构建连本地中继的调试包"
(cd "$ROOT/NextypeAndroid" && ./gradlew -q assembleDebug -PnextypeE2eRelayUrl=ws://10.0.2.2:8444)

step "安装到干净状态"
adb -s "$SERIAL" uninstall "$APP_ID" >/dev/null 2>&1 || true
adb -s "$SERIAL" install -r "$ROOT/NextypeAndroid/app/build/outputs/apk/debug/app-debug.apk" >/dev/null

step "启动本地中继与脚本电脑端"
node "$HERE/stub-desktop.js" 8444 8445 &
STUB_PID=$!
for _ in $(seq 1 50); do
    curl -sf "$CONTROL/state" >/dev/null && break
    sleep 0.1
done
curl -sf "$CONTROL/state" >/dev/null || { echo "❌ 本地测试环境未就绪" >&2; exit 1; }

control() { curl -sf -X POST "$CONTROL/$1" >/dev/null; }
flow() {
    step "$1"
    maestro --device "$SERIAL" test "$HERE/android-flows/$1.yaml"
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
expect_received "e2e send ok" "paste-enter"

control "mode?value=fail"
flow "03_失败回执"
expect_received "failure case" "paste"
control "mode?value=ack"

flow "04_草稿恢复"

control "offline"
flow "05_电脑离线"
expect_not_received "offline case"
control "online"
flow "06_电脑恢复后发送"
expect_received "offline case" "paste-enter"

# Maestro 在 Android 上不能输入中文：直接把中文写进调试包的草稿存储，由 App 启动时恢复
write_draft() {
    adb -s "$SERIAL" shell am force-stop "$APP_ID"
    adb -s "$SERIAL" shell "run-as $APP_ID sh -c 'cat > shared_prefs/DraftPrefs.xml'" <<XML
<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name="draft">$1</string>
</map>
XML
}

write_draft "中文草稿：你好，落笔"
flow "07_中文草稿发送"
expect_received "中文草稿：你好，落笔" "paste-enter"

write_draft "排队用例：连上后自动发出"
flow "08_未连上就发送"
expect_received "排队用例：连上后自动发出" "paste-enter"

# 中继停机 20 秒再恢复；App 期间一直在重连，恢复后应自己连回
control "relay-down"
sleep 20
control "relay-up"
flow "09_中继重启后恢复"
expect_received "relay back" "paste-enter"

# 关掉模拟器的 Wi‑Fi，默认网络切到蜂窝；App 应立即重建连接
step "切换网络：关闭 Wi‑Fi"
adb -s "$SERIAL" shell svc wifi disable
sleep 3
flow "10_切换网络后发送"
adb -s "$SERIAL" shell svc wifi enable
expect_received "after network switch" "paste-enter"

printf '\n✅ Android 端到端测试全部通过\n'
