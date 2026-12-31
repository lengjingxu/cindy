package app.cindy.xiaoban;

import android.app.*;
import android.content.Context;
import android.graphics.*;
import android.os.Bundle;
import java.io.*;
import java.nio.*;
import java.util.*;

public final class Probe extends Instrumentation {
  private Bundle args;

  @Override
  public void onCreate(Bundle input) {
    args = input;
    start();
  }

  private void check(boolean ok, String action) {
    if (!ok) throw new AssertionError(action);
  }

  private String play(Voice voice, String name) throws Exception {
    try (InputStream in = getContext().getAssets().open(name + ".pcm")) {
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      for (int n; (n = in.read(buf)) != -1; ) out.write(buf, 0, n);
      ShortBuffer pcm =
          ByteBuffer.wrap(out.toByteArray()).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer();
      short[] frame = new short[1280];
      for (int i = 0; pcm.hasRemaining() || i < 27; ) {
        Arrays.fill(frame, (short) 0);
        if (pcm.hasRemaining()) pcm.get(frame, 0, Math.min(frame.length, pcm.remaining()));
        else i++;
        String q = voice.feed(frame, frame.length);
        if (q != null) return q;
      }
      return "";
    }
  }

  private void face(Context context, EarService.State s, Canvas proof, int index) {
    runOnMainSync(
        () -> {
          EarService.state = s;
          EarService.level = .7f;
          FaceView face = new FaceView(context);
          face.layout(0, 0, 720, 1280);
          Bitmap b = Bitmap.createBitmap(720, 1280, Bitmap.Config.ARGB_8888);
          face.draw(new Canvas(b));
          try (OutputStream out = context.openFileOutput(s.name() + ".png", 0)) {
            b.compress(Bitmap.CompressFormat.PNG, 100, out);
          } catch (IOException e) {
            throw new AssertionError(e);
          }
          if (index >= 0)
            proof.drawBitmap(
                b,
                new Rect(0, 320, 720, 1040),
                new Rect(index * 384, 0, index * 384 + 384, 384),
                new Paint(Paint.FILTER_BITMAP_FLAG));
          b.recycle();
        });
  }

  @Override
  public void onStart() {
    Bundle result = new Bundle();
    Context ctx = getTargetContext();
    StringBuilder cases = new StringBuilder();
    try {
      if (args.containsKey("deriveOnly")) {
        String qr = args.getString("qr");
        String host = qr.split(":")[2];
        String manual = args.getString("manual");
        check(qr.equals(Invite.parse(host, manual)), "manual to QR");
        check(
            qr.equals(
                Invite.parse(host, manual.toLowerCase(java.util.Locale.ROOT).replace("-", " "))),
            "lower case and spaces");
        check(qr.equals(Invite.parse("", qr)), "full invite");
        for (String bad : new String[] {"", "1234", manual + "0"}) {
          try {
            Invite.parse(host, bad);
            throw new AssertionError("bad manual entry accepted");
          } catch (Gateway.Problem expected) {
          }
        }
        cases.append("manual invite OK ");
      } else if (args.containsKey("qr")) {
        // A previous isolated run may have been interrupted after pairing.
        Gateway.forget(ctx);
        check(!Gateway.paired(ctx), "clean debug fixture");
        String qr = args.getString("qr");
        String[] parts = qr.split(":");
        if (parts[1].equals("1")) {
          parts[4] = (parts[4].startsWith("a") ? "b" : "a") + parts[4].substring(1);
          try {
            Gateway.pair(ctx, String.join(":", parts));
            throw new AssertionError("accepted a mismatched pin");
          } catch (javax.net.ssl.SSLHandshakeException expected) {
            check(!Gateway.paired(ctx), "no link on pin mismatch");
          }
        } else {
          check(Relay.valid(parts), "relay QR");
          parts[5] = (parts[5].startsWith("a") ? "b" : "a") + parts[5].substring(1);
          try {
            Gateway.pair(ctx, String.join(":", parts));
            throw new AssertionError("incorrect key");
          } catch (Gateway.Problem expected) {
            check(
                expected.getMessage().contains("配对已失效") && !Gateway.paired(ctx),
                "reject wrong key");
          }
        }
        Gateway.pair(ctx, qr);
        try {
          check(new Gateway().ask(ctx, "现在几点").equals("设备回复"), "device reply");
        } finally {
          Gateway.forget(ctx);
        }
        cases.append("TLS round trip OK ");
      } else {
        try (Speaker speaker = new Speaker(ctx)) {
          float[] audio = speaker.render("现在是二十二点。").getSamples();
          double energy = 0;
          for (float v : audio) energy += v * v;
          check(audio.length > 3000 && energy > 0.1, "non silent");
          cases.append("local TTS frames=" + audio.length + "\n");
          speaker.say("我在听。", () -> cases.append("PLAY\n"));
        }
        Bitmap sheet = Bitmap.createBitmap(1536, 384, Bitmap.Config.ARGB_8888);
        Canvas proof = new Canvas(sheet);
        List<EarService.State> order =
            Arrays.asList(
                EarService.State.READY,
                EarService.State.HEAR,
                EarService.State.THINK,
                EarService.State.SAY);
        for (EarService.State s : EarService.State.values()) face(ctx, s, proof, order.indexOf(s));
        try (OutputStream stream = ctx.openFileOutput("states.png", 0)) {
          sheet.compress(Bitmap.CompressFormat.PNG, 100, stream);
        }
        sheet.recycle();
        try (Voice voice = new Voice(ctx, Voice.DEFAULT)) {
          voice.reset();
          play(voice, "现在几点");
          check(!voice.awake(), "false wake");
          for (String phrase : Voice.words(Voice.DEFAULT)) {
            for (boolean split : new boolean[] {true, false}) {
              voice.reset();
              if (split) {
                String word = play(voice, phrase);
                check(word.isEmpty() && voice.awake(), "standalone " + phrase + " " + word);
              }
              String q = play(voice, (split ? "" : phrase) + "现在几点");
              cases.append(phrase + " split=" + split + " text=" + q + "\n");
              check(voice.awake() && q.contains("几点") && q.length() < 7, "question");
              check(EarService.local(q).startsWith("现在是"), "local time");
            }
          }
        }
      }
      result.putString("stream", cases + "PASS\n");
      finish(Activity.RESULT_OK, result);
    } catch (Throwable e) {
      result.putString("stream", cases + "FAILED " + android.util.Log.getStackTraceString(e));
      finish(Activity.RESULT_CANCELED, result);
    }
  }
}
