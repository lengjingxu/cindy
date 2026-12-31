#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
: "${XIAOBAN_AVD:?Set XIAOBAN_AVD to an isolated emulator serial}"
[[ $XIAOBAN_AVD =~ ^emulator-[0-9]+$ ]]
mkdir -p .deps/test
for word in 你好小艾 土地土地 你好小艾现在几点 土地土地现在几点 现在几点; do
  say -v Tingting -r 175 -o .deps/phrase.aiff "$word"
  ffmpeg -v error -y -i .deps/phrase.aiff -ac 1 -ar 16000 -f s16le ".deps/test/$word.pcm"
done
./gradlew "$@" :app:assembleDebug :app:assembleDebugAndroidTest
device=(adb -s "$XIAOBAN_AVD")
"${device[@]}" install -r --user 0 app/build/outputs/apk/debug/app-debug.apk
"${device[@]}" install -r --user 0 app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
"${device[@]}" shell am instrument --user 0 -w app.cindy.xiaoban.debug.test/app.cindy.xiaoban.Probe | tee .deps/probe.log
grep -qx 'PASS' .deps/probe.log
"${device[@]}" exec-out run-as app.cindy.xiaoban.debug cat files/states.png > .deps/states.png
cd ..
npm test
