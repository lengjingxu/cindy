package app.cindy.xiaoban;

import android.content.Context;
import android.media.*;
import android.os.SystemClock;
import com.k2fsa.sherpa.onnx.*;
import java.util.regex.*;

// A local voice packaged with the app. Feed short clauses to bound the first-audio delay.
final class Speaker implements AutoCloseable {
  private final OfflineTts model;
  private static final Pattern CHUNK = Pattern.compile("[^。？！；，\\n!?]{1,34}[。？！；，\\n!?]*");

  Speaker(Context ctx) {
    OfflineTtsConfig c = new OfflineTtsConfig();
    c.getModel().setNumThreads(2);
    OfflineTtsVitsModelConfig v = c.getModel().getVits();
    v.setModel("tts/model.onnx");
    v.setTokens("tts/tokens.txt");
    v.setLexicon("tts/lexicon.txt");
    c.setRuleFsts("tts/phone.fst,tts/date.fst,tts/number.fst");
    model = new OfflineTts(ctx.getAssets(), c);
  }

  GeneratedAudio render(String text) {
    return model.generate(text, 0, 1.0f);
  }

  void say(String text, Runnable started) throws InterruptedException {
    int rate = model.sampleRate();
    int buffer =
        Math.max(
            AudioTrack.getMinBufferSize(
                rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT),
            rate);
    AudioTrack track =
        new AudioTrack.Builder()
            .setBufferSizeInBytes(buffer)
            .setAudioAttributes(
                new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build())
            .setAudioFormat(
                new AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                    .setSampleRate(rate)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build())
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build();
    int total = 0;
    try {
      Matcher m = CHUNK.matcher(text);
      while (m.find()) {
        String part = m.group().trim();
        if (!part.matches("(?s).*[一-龥A-Za-z0-9].*")) continue;
        if (Thread.interrupted()) throw new InterruptedException();
        float[] frames = render(part).getSamples();
        if (Thread.interrupted()) throw new InterruptedException();
        if (frames.length == 0) continue;
        if (total == 0) {
          track.play();
          started.run();
        }
        for (int i = 0; i < frames.length; ) {
          if (Thread.interrupted()) throw new InterruptedException();
          int written =
              track.write(frames, i, Math.min(2048, frames.length - i), AudioTrack.WRITE_BLOCKING);
          if (written <= 0) throw new IllegalStateException();
          i += written;
          total += written;
        }
      }
      if (total == 0) throw new IllegalStateException();
      long deadline = SystemClock.elapsedRealtime() + 3000;
      while (track.getPlaybackHeadPosition() < total && SystemClock.elapsedRealtime() < deadline)
        Thread.sleep(30);
    } finally {
      track.release();
    }
  }

  public void close() {
    model.release();
  }
}
