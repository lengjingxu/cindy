package app.cindy.xiaoban;

import android.content.Context;
import java.io.*;
import java.util.*;
import java.util.zip.*;
import org.json.*;
import org.vosk.*;

final class Voice implements AutoCloseable {
  static final String DEFAULT = "你好小艾，土地土地";
  static final int RATE = 16000;
  private final Model model;
  private final Recognizer keyword, dictation;
  private final List<String> aliases = new ArrayList<>();
  private final short[] history = new short[RATE * 2];
  private int head, length;
  private boolean listening, replay;
  private String accepted = "";

  // The bundled model never needs a network connection. Publish only after a complete copy.
  static synchronized File install(Context ctx) throws IOException {
    File base = ctx.getNoBackupFilesDir(), dest = new File(base, "cn-0.22");
    if (dest.isDirectory()) return dest;
    File staging = new File(base, "unpack-cn");
    try (ZipInputStream in =
        new ZipInputStream(new BufferedInputStream(ctx.getAssets().open("cn.zip")))) {
      byte[] buf = new byte[65536];
      for (ZipEntry e; (e = in.getNextEntry()) != null; ) {
        if (e.isDirectory()) continue;
        File f = new File(staging, e.getName());
        if (!f.getCanonicalPath().startsWith(staging.getCanonicalPath() + "/"))
          throw new IOException();
        f.getParentFile().mkdirs();
        try (OutputStream os = new BufferedOutputStream(new FileOutputStream(f))) {
          int n;
          while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
        }
      }
    }
    if (!new File(staging, "vosk-model-small-cn-0.22").renameTo(dest)) throw new IOException();
    return dest;
  }

  static String[] words(String input) {
    return input.trim().split("[、，,\\n\\s]+");
  }

  Voice(Context ctx, String phrases) throws Exception {
    model = new Model(install(ctx).getPath());
    JSONArray list = new JSONArray();
    for (String s : words(phrases)) {
      if (s.equals("你好小艾") || s.equals("你好小爱")) {
        add(list, "你好 小艾");
        add(list, "你好 小爱");
      } else if (s.equals("土地土地")) {
        add(list, "土地 土地");
        add(list, "徒弟 徒弟");
        add(list, "土地 徒弟");
        add(list, "徒弟 土地");
      } else {
        StringBuilder tokens = new StringBuilder();
        for (int i = 0; i < s.length(); i++) tokens.append(s.charAt(i)).append(' ');
        add(list, tokens.toString().trim());
      }
    }
    list.put("[unk]");
    keyword = new Recognizer(model, RATE, list.toString());
    dictation = new Recognizer(model, RATE);
  }

  private void add(JSONArray array, String value) {
    array.put(value);
    aliases.add(value.replace(" ", ""));
  }

  private static String decode(Recognizer r, boolean end) throws JSONException {
    return new JSONObject(end ? r.getResult() : r.getPartialResult())
        .optString(end ? "text" : "partial")
        .replace(" ", "");
  }

  private String remainder(String text) {
    for (String k : aliases) if (text.startsWith(k)) return text.substring(k.length());
    return null;
  }

  void reset() {
    listening = false;
    replay = false;
    head = length = 0;
    accepted = "";
    keyword.reset();
    dictation.reset();
    Arrays.fill(history, (short) 0);
  }

  void wake() {
    reset();
    listening = true;
  }

  boolean awake() {
    return listening;
  }

  // null = still processing. A ring buffer lets a single utterance include the question.
  // During replay, discard every transcript whose wake prefix cannot be confirmed.
  String feed(short[] samples, int count) throws JSONException {
    if (!listening) {
      for (int i = 0; i < count; i++) {
        history[head] = samples[i];
        head = (head + 1) % history.length;
      }
      length = Math.min(length + count, history.length);
      boolean end = keyword.acceptWaveForm(samples, count);
      String prediction = decode(keyword, end);
      if (remainder(prediction.replaceFirst("^\\[unk\\]", "")) != null) {
        listening = true;
        short[] tail = new short[length];
        for (int i = 0; i < length; i++)
          tail[i] = history[(head - length + i + history.length) % history.length];
        boolean done = dictation.acceptWaveForm(tail, length);
        Arrays.fill(tail, (short) 0);
        Arrays.fill(history, (short) 0);
        replay = true;
        keyword.reset();
        if (done) return finishSegment();
      } else if (end) {
        length = head = 0;
      }
      return null;
    }
    boolean done = dictation.acceptWaveForm(samples, count);
    if (done) return finishSegment();
    String partial = decode(dictation, false);
    String q = remainder(partial);
    accepted = q != null ? q : replay ? "" : partial;
    return null;
  }

  private String finishSegment() throws JSONException {
    String text = decode(dictation, true), q = remainder(text);
    if (replay && q == null) q = "";
    replay = false;
    accepted = "";
    if (q == null) q = text;
    return q.isEmpty() ? null : q;
  }

  String last() {
    return accepted;
  }

  public void close() {
    keyword.close();
    dictation.close();
    model.close();
  }
}
