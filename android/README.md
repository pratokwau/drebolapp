# Drebol VPN для Android

То же приложение, что Mac-клиент 0.3.2, для Android: серый премиальный
интерфейс (WebView, тот же экран и мост `window.drebol`, что preload.js),
вход через кабинет в браузере (Telegram/Яндекс/Google/код на почту),
бесконечная сессия, подписка подгружается сама, страны Финляндия/Германия/
Франция по три варианта + Автовыбор, пинг, скорость/время/отдача и суммарный трафик сессии,
настройки RU-direct и обновлений.

Подключение — настоящий VPN: `VpnService` (TUN) + sing-box внутри
процесса через libbox. CDN-варианты -2 (VLESS XHTTP) обслуживает xray
отдельным процессом на 127.0.0.1:2413, sing-box ходит в него
socks-outbound'ом — как на Mac. Своё приложение исключено из туннеля,
сокеты sing-box защищаются `protect(fd)`.

## Стек и сборка

Без Gradle: `build.sh` = aapt2 + javac + d8 + zipalign + apksigner.
Инструменты локально в `~/workspace/android-tools`: JDK 17, Android SDK 35,
NDK 28, Go. libbox.aar собирается из sing-box v1.14.11:

```
export JAVA_HOME=~/workspace/android-tools/jdk
export ANDROID_HOME=~/workspace/android-tools/sdk
export ANDROID_NDK_HOME=$ANDROID_HOME/ndk/28.0.13004108
cd ~/workspace/android-tools/sing-box   # тег v1.14.11
gomobile bind -o ~/workspace/android-tools/libbox.aar \
  -target android/arm64 -androidapi 24 -javapkg=io.nekohasekai -libname=box \
  -trimpath -buildvcs=false -ldflags "-s -w -buildid= -checklinkname=0" \
  -tags "with_gvisor,with_quic,with_utls,with_clash_api,http2legacy,badlinkname,tfogo_checklinkname0" \
  ./experimental/libbox
```

xray — официальный Xray-android-arm64-v8a (v26.12.22), бинарь лежит как
`jniLibs/arm64-v8a/libxray.so` и запускается из nativeLibraryDir.
Rule-set geosite-category-ru/geoip-ru (.srs) в assets/rules.

Сборка APK: `./build.sh` → `build/Drebol-VPN-Android-0.2.0.apk`.
Ключ подписи свой, генерируется в `keystore/` при первой сборке и в git
не попадает — обновления поверх старого встанут только с тем же ключом,
keystore не терять.

Только arm64-v8a, minSdk 24. Версия Android — своя нумерация с 0.1.0.
Обновления проверяются по `https://app.drebol.tech/version.json`,
поле `android` (Mac-поля version/arm64/x64 не трогаются).
