#!/usr/bin/env bash
# Сборка Drebol VPN Android без Gradle: aapt2 + javac + d8 + zipalign + apksigner.
# Инструменты: ~/workspace/android-tools (JDK 17, Android SDK 35, NDK 28).
# libbox.aar собирается из sing-box v1.14.11 (gomobile, arm64) в android/libs/.
set -euo pipefail
cd "$(dirname "$0")"
TOOLS="${ANDROID_TOOLS:-$HOME/workspace/android-tools}"
export JAVA_HOME="$TOOLS/jdk"
export PATH="$JAVA_HOME/bin:$PATH"
SDK="$TOOLS/sdk"
BT="$SDK/build-tools/35.0.0"
ANDROID_JAR="$SDK/platforms/android-35/android.jar"
VERSION_NAME="${VERSION_NAME:-0.2.4}"
VERSION_CODE="${VERSION_CODE:-6}"
OUT="${OUT:-$PWD/build/Drebol-VPN-Android-$VERSION_NAME.apk}"
WORK="$PWD/build/work"
rm -rf "$WORK"
mkdir -p "$WORK" "$(dirname "$OUT")" libs

if [ ! -f libs/libbox.aar ]; then
  if [ -f "$TOOLS/libbox.aar" ]; then
    cp "$TOOLS/libbox.aar" libs/libbox.aar
  else
    echo "Нет libs/libbox.aar — собери libbox из sing-box (см. README.md)" >&2
    exit 1
  fi
fi

# --- libbox.aar -> classes.jar + libbox.so ---
mkdir -p "$WORK/libbox"
python3 - "$WORK" <<'PY'
import zipfile, sys, os
work = sys.argv[1]
z = zipfile.ZipFile('libs/libbox.aar')
for name in z.namelist():
    if name == 'classes.jar' or name.startswith('jni/arm64-v8a/'):
        dest = os.path.join(work, 'libbox', os.path.basename(name))
        open(dest, 'wb').write(z.read(name))
        print('libbox:', name)
PY


# --- xray и rule-set: бинарники в git не лежат, качаем при отсутствии ---
if [ ! -f app/src/main/jniLibs/arm64-v8a/libxray.so ]; then
  mkdir -p app/src/main/jniLibs/arm64-v8a
  curl -sL --max-time 300 -o "$WORK/xray.zip" \
    https://github.com/XTLS/Xray-core/releases/download/v26.12.22/Xray-android-arm64-v8a.zip
  python3 -c "import zipfile,sys; open('app/src/main/jniLibs/arm64-v8a/libxray.so','wb').write(zipfile.ZipFile(sys.argv[1]).read('xray'))" "$WORK/xray.zip"
fi
mkdir -p app/src/main/assets/rules
[ -f app/src/main/assets/rules/geosite-category-ru.srs ] || curl -sL --max-time 120 \
  -o app/src/main/assets/rules/geosite-category-ru.srs \
  https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ru.srs
[ -f app/src/main/assets/rules/geoip-ru.srs ] || curl -sL --max-time 120 \
  -o app/src/main/assets/rules/geoip-ru.srs \
  https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-ru.srs
# подушка и шрифты интерфейса — те же, что в Mac-клиенте (renderer/)
mkdir -p app/src/main/assets/www/fonts
[ -f app/src/main/assets/www/pillow.png ] || cp ../renderer/pillow.png app/src/main/assets/www/
[ -f app/src/main/assets/www/fonts/Unbounded.woff2 ] || cp ../renderer/fonts/*.woff2 app/src/main/assets/www/fonts/

# --- ресурсы ---
"$BT/aapt2" compile --dir app/src/main/res -o "$WORK/res.zip"
"$BT/aapt2" link \
  -o "$WORK/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest app/src/main/AndroidManifest.xml \
  -A app/src/main/assets \
  --java "$WORK/gen" \
  --min-sdk-version 24 \
  --target-sdk-version 35 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  "$WORK/res.zip"

# --- Java ---
mkdir -p "$WORK/classes"
find app/src/main/java "$WORK/gen" -name '*.java' > "$WORK/sources.txt"
"$JAVA_HOME/bin/javac" -source 8 -target 8 -encoding UTF-8 \
  -cp "$ANDROID_JAR:$WORK/libbox/classes.jar" \
  -d "$WORK/classes" @"$WORK/sources.txt"

# --- dex ---
mkdir -p "$WORK/dex"
"$BT/d8" --lib "$ANDROID_JAR" --min-api 24 --output "$WORK/dex" \
  $(find "$WORK/classes" -name '*.class') "$WORK/libbox/classes.jar"

# --- упаковка: dex + нативные библиотеки (без сжатия, для zipalign -p) ---
python3 - "$WORK" <<'PY'
import zipfile, sys, os
work = sys.argv[1]
apk = os.path.join(work, 'unsigned.apk')
with zipfile.ZipFile(apk, 'a', zipfile.ZIP_DEFLATED) as z:
    dex_dir = os.path.join(work, 'dex')
    for name in sorted(os.listdir(dex_dir)):
        if name.endswith('.dex'):
            z.write(os.path.join(dex_dir, name), name)
    z.write(os.path.join(work, 'libbox', 'libbox.so'),
            'lib/arm64-v8a/libbox.so', zipfile.ZIP_DEFLATED)
    z.write('app/src/main/jniLibs/arm64-v8a/libxray.so',
            'lib/arm64-v8a/libxray.so', zipfile.ZIP_DEFLATED)
print('packed')
PY

# --- ключ подписи (свой, в keystore/, в git не попадает) ---
mkdir -p keystore
if [ ! -f keystore/drebol.keystore ]; then
  PASS="$(python3 -c 'import secrets; print(secrets.token_hex(24))')"
  printf '%s' "$PASS" > keystore/pass.txt
  chmod 600 keystore/pass.txt
  "$JAVA_HOME/bin/keytool" -genkeypair -keystore keystore/drebol.keystore \
    -alias drebol -keyalg RSA -keysize 4096 -validity 10000 \
    -storepass "$PASS" -keypass "$PASS" \
    -dname "CN=Drebol VPN, O=Drebol, C=RU" >/dev/null
  chmod 600 keystore/drebol.keystore
fi
PASS="$(cat keystore/pass.txt)"

"$BT/zipalign" -f -p 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
"$BT/apksigner" sign --ks keystore/drebol.keystore \
  --ks-pass "pass:$PASS" --key-pass "pass:$PASS" \
  --out "$OUT" "$WORK/aligned.apk"
"$BT/apksigner" verify --verbose "$OUT" | head -5
ls -la "$OUT"
sha256sum "$OUT"
