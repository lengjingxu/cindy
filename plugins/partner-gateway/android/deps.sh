#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p .deps/assets
get() {
  local dst=.deps/$1
  if [[ ! -f "$dst" ]]; then
    curl -fsSL --retry 3 --proto '=https' "$3" -o "$dst.part"
    echo "$2  $dst.part" | shasum -a 256 -c -
    mv "$dst.part" "$dst"
  fi
  echo "$2  $dst" | shasum -a 256 -c -
}
repo=https://repo.maven.apache.org/maven2
get vosk.aar ab2f8b91ac8051561aa325546b35fed9a68b36b8121bac5c6fb927525c4adfad "$repo/com/alphacephei/vosk-android/0.3.75/vosk-android-0.3.75.aar"
get jna.aar 7f053e3ec99e14dd71259c82c1c8a02738d64a13c31226b2acc170f3060951e0 "$repo/net/java/dev/jna/jna/5.18.1/jna-5.18.1.aar"
get zxing.jar 8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82 "$repo/com/google/zxing/core/3.5.3/core-3.5.3.jar"
get assets/cn.zip 3af8b0e7e0f835ae9d414ce5df580237a3cfb08d586c9fbbb0f7ff29ad5b14ba https://alphacephei.com/vosk/models/vosk-model-small-cn-0.22.zip
sherpa=https://github.com/k2-fsa/sherpa-onnx/releases/download
get sherpa.aar 0a8a733aeec4da28f0a22375606ee1c7d8b9c7125babd707a9a0d4e3a3975087 "$sherpa/v2.0.4/sherpa-onnx-static-link-onnxruntime-2.0.4.aar"
get aishell3.tar.bz2 ab468db3a3308cdd861495e0db2f25d79418a0c00639f74944c7cdf5dd8c6ec1 "$sherpa/tts-models/vits-icefall-zh-aishell3.tar.bz2"
mkdir -p .deps/assets/tts
tar -xjf .deps/aishell3.tar.bz2 --strip-components=1 -C .deps/assets/tts vits-icefall-zh-aishell3/{model.onnx,tokens.txt,lexicon.txt,phone.fst,date.fst,number.fst}
