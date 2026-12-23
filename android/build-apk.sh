#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK_ROOT="$(printenv ANDROID_SDK_ROOT 2>/dev/null || true)"
if [ -z "$SDK_ROOT" ]; then SDK_ROOT="$(printenv ANDROID_HOME 2>/dev/null || true)"; fi
ANDROID_KEYSTORE="$(printenv ANDROID_KEYSTORE 2>/dev/null || true)"
KEYSTORE_PASSWORD="$(printenv ANDROID_KEYSTORE_PASSWORD 2>/dev/null || true)"
KEYSTORE_PASSWORD_FILE="$(printenv ANDROID_KEYSTORE_PASSWORD_FILE 2>/dev/null || true)"
if [ -z "$KEYSTORE_PASSWORD" ] && [ -n "$KEYSTORE_PASSWORD_FILE" ]; then KEYSTORE_PASSWORD="$(tr -d '\r\n' < "$KEYSTORE_PASSWORD_FILE")"; fi
KEY_ALIAS="$(printenv ANDROID_KEY_ALIAS 2>/dev/null || true)"
BUILD_TOOLS_VERSION="$(printenv ANDROID_BUILD_TOOLS_VERSION 2>/dev/null || true)"
PLATFORM="$(printenv ANDROID_PLATFORM 2>/dev/null || true)"
TMP_PARENT="$(printenv TMPDIR 2>/dev/null || true)"

if [ -z "$SDK_ROOT" ] || [ -z "$ANDROID_KEYSTORE" ] || [ -z "$KEYSTORE_PASSWORD" ]; then
  echo "Set ANDROID_SDK_ROOT, ANDROID_KEYSTORE and a keystore password." >&2
  exit 2
fi
if [ -z "$KEY_ALIAS" ]; then KEY_ALIAS="androiddebugkey"; fi
if [ -z "$BUILD_TOOLS_VERSION" ]; then BUILD_TOOLS_VERSION="36.0.0"; fi
if [ -z "$PLATFORM" ]; then PLATFORM="android-36"; fi
if [ -z "$TMP_PARENT" ]; then TMP_PARENT="/tmp"; fi

BUILD_TOOLS="$SDK_ROOT/build-tools/$BUILD_TOOLS_VERSION"
ANDROID_JAR="$SDK_ROOT/platforms/$PLATFORM/android.jar"
AAPT="$BUILD_TOOLS/aapt"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"
for tool in "$AAPT" "$D8" "$ZIPALIGN" "$APKSIGNER" "$ANDROID_JAR"; do
  if [ ! -e "$tool" ]; then echo "Missing Android SDK tool: $tool" >&2; exit 2; fi
done

VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/package.json")"
IFS=. read -r MAJOR MINOR PATCH <<< "$VERSION"
VERSION_CODE=$((MAJOR * 10000 + MINOR * 100 + PATCH))
WORK="$(mktemp -d "$TMP_PARENT/fleetmonitor-apk.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/gen" "$WORK/classes" "$WORK/dex" "$WORK/assets/renderer" "$WORK/assets/assets" "$WORK/res/drawable"
cp "$ROOT/android/src/main/AndroidManifest.xml" "$WORK/AndroidManifest.xml"
cp -R "$ROOT/android/src/main/res/." "$WORK/res/"
cp "$ROOT/src/assets/icon.png" "$WORK/res/drawable/icon.png"
cp "$ROOT/src/renderer/index.html" "$WORK/assets/renderer/index.html"
cp "$ROOT/src/renderer/app.js" "$WORK/assets/renderer/app.js"
cp "$ROOT/src/renderer/styles.css" "$WORK/assets/renderer/styles.css"
cp "$ROOT/src/assets/icon.png" "$WORK/assets/assets/icon.png"
cp "$ROOT/android/mobile.css" "$WORK/assets/renderer/mobile.css"

python3 - "$WORK/assets/renderer/index.html" "$WORK/assets/renderer/app.js" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
text = text.replace('<link rel="stylesheet" href="styles.css" />',
                    '<link rel="stylesheet" href="styles.css" /><link rel="stylesheet" href="mobile.css" />')
text = text.replace('<script src="app.js"></script>',
                    '<script src="../fleet-android.js"></script><script src="app.js"></script>')
controls = (
    '<div id="androidZoomControls" role="group" aria-label="界面缩放">'
    '<button id="androidZoomOut" type="button" aria-label="缩小">−</button>'
    '<span id="androidZoomValue">100%</span>'
    '<button id="androidZoomIn" type="button" aria-label="放大">+</button>'
    '<button id="androidZoomReset" type="button">复位</button></div>'
)
pairing = (
    '<div id="androidPairing" class="modal-wrap hidden"><form id="androidPairForm" class="modal">'
    '<h3>连接 Fleet Monitor 控制台</h3>'
    '<label class="field"><span>控制台地址</span><input name="controller" type="url" placeholder="http://设备地址:9112" required></label>'
    '<label class="field"><span>访问令牌</span><input name="token" type="password" required></label>'
    '<p id="androidPairStatus" role="status"></p>'
    '<div class="row"><button type="button" class="btn ghost" id="androidPairCancel">取消</button>'
    '<button class="btn" type="submit">连接</button></div></form></div>'
)
text = text.replace('<div class="toolbar-right">', '<div class="toolbar-right"><button class="btn ghost" id="androidPair">配对</button>' + controls, 1)
text = text.replace('<script src="../fleet-android.js">', pairing + '<script src="../fleet-android.js">', 1)
path.write_text(text, encoding="utf-8")
app_path = Path(sys.argv[2])
app = app_path.read_text(encoding="utf-8")
marker = "window.addEventListener('wheel',"
if marker not in app:
    raise SystemExit("Renderer zoom hook marker was not found.")
app = app.replace(marker, "window.fleetAndroidApplyZoom = applyZoom;\n" + marker, 1)
app_path.write_text(app, encoding="utf-8")
PY

cp "$ROOT/android/fleet-android.template.js" "$WORK/assets/fleet-android.js"

"$AAPT" package -f -m -J "$WORK/gen" -M "$WORK/AndroidManifest.xml" -S "$WORK/res" -A "$WORK/assets" \
  -I "$ANDROID_JAR" --min-sdk-version 23 --target-sdk-version 35 \
  --version-code "$VERSION_CODE" --version-name "$VERSION" -F "$WORK/unsigned.apk"

javac -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -d "$WORK/classes" \
  "$ROOT/android/src/main/java/com/fleetmonitor/app/MainActivity.java" \
  "$WORK/gen/io/fleetmonitor/community/R.java"

find "$WORK/classes" -name '*.class' -print0 | xargs -0 "$D8" --min-api 23 --lib "$ANDROID_JAR" --output "$WORK/dex"
(cd "$WORK/dex" && "$AAPT" add "$WORK/unsigned.apk" classes.dex)
"$ZIPALIGN" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

OUTPUT="$ROOT/android/FleetMonitor-$VERSION-android.apk"
ANDROID_KEYSTORE_PASSWORD="$KEYSTORE_PASSWORD" "$APKSIGNER" sign \
  --ks "$ANDROID_KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
  --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEYSTORE_PASSWORD \
  --out "$OUTPUT" "$WORK/aligned.apk"
"$APKSIGNER" verify --verbose "$OUTPUT"
"$AAPT" dump badging "$OUTPUT" | grep -E '^(package:|sdkVersion:|targetSdkVersion:)'
echo "APK_PATH=$OUTPUT"
echo "APK_SHA256=$(shasum -a 256 "$OUTPUT" | awk '{print $1}')"
