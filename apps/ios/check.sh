#!/bin/bash
set -euo pipefail

# 从仓库根目录运行。模拟器使用本机临时签名，设备构建不读取分发凭据。
if (( $# != 0 )); then
  echo '未签名验证不接受分发参数。' >&2
  exit 2
fi
version=$(python3 -B -c 'import sys; sys.path.insert(0, "apps/ios"); from version import product_version; print(product_version())')
xcodebuild -version
xcrun --sdk iphoneos --show-sdk-version
work="$PWD/.tmp/ios"
mkdir -p "$work"
# 用同一检出的脚本比对测试包的宿主和设备包，不仅核对包内自带的摘要。
PATH="$PATH:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin" bun apps/ios/build-local.ts "$work/Local.js"
verify_runtime() {
  if ! cmp -s "$work/Local.js" "$1/Local.js"; then
    echo "应用内脚本与当前源码不一致：$1/Local.js" >&2
    return 1
  fi
  python3 -B -c 'import sys; from pathlib import Path; sys.path.insert(0, "apps/ios"); from version import verify_runtime; verify_runtime(Path(sys.argv[1]))' "$1"
}
args=(-project apps/ios/QyWork.xcodeproj -scheme QyWork -derivedDataPath "$work/DerivedData")
simulator=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
choices = []
for runtime, devices in json.load(sys.stdin)["devices"].items():
    if ".iOS-" not in runtime:
        continue
    version = tuple(map(int, runtime.split(".iOS-")[-1].split("-")))
    for device in devices:
        if version >= (18, 4) and device["name"].startswith("iPhone") and device["isAvailable"]:
            choices.append((version, device["udid"]))
if not choices:
    sys.exit("需要可用的 iOS 18.4 或更高版本 iPhone 模拟器。")
print(max(choices)[1])
')
xcodebuild "${args[@]}" -configuration Debug -destination "platform=iOS Simulator,id=$simulator" \
  -parallel-testing-enabled NO test
verify_runtime "$work/DerivedData/Build/Products/Debug-iphonesimulator/QyWork.app"
xcodebuild "${args[@]}" -configuration Release -destination 'generic/platform=iOS' \
  CODE_SIGNING_ALLOWED=NO build
app="$work/DerivedData/Build/Products/Release-iphoneos/QyWork.app"
test -x "$app/QyWork"
test "$(plutil -extract CFBundleShortVersionString raw "$app/Info.plist")" = "$version"
test "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" = 'dev.qywork.ios'
test ! -e "$app/embedded.mobileprovision"
test ! -e "$app/_CodeSignature"
test ! -e "$app/PlugIns/QyWorkTests.xctest"
verify_runtime "$app"
xcrun lipo "$app/QyWork" -verify_arch arm64
