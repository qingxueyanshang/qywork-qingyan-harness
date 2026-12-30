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
xcodebuild "${args[@]}" -configuration Release -destination 'generic/platform=iOS' \
  CODE_SIGNING_ALLOWED=NO build
app="$work/DerivedData/Build/Products/Release-iphoneos/QyWork.app"
test -x "$app/QyWork"
test "$(plutil -extract CFBundleShortVersionString raw "$app/Info.plist")" = "$version"
test "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" = 'dev.qywork.ios'
test ! -e "$app/embedded.mobileprovision"
test ! -e "$app/_CodeSignature"
test ! -e "$app/PlugIns/QyWorkTests.xctest"
xcrun lipo "$app/QyWork" -verify_arch arm64
