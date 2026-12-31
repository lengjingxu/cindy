package app.cindy.xiaoban;

import android.util.Base64;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;

/** The relay handles an independent access token. Only the endpoints have the voice key. */
final class Relay {
  private final String room;
  private final String id = UUID.randomUUID().toString();
  private final SecretKeySpec key;

  static boolean validHost(String host) {
    return host.length() <= 200
        && host.matches("(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}");
  }

  static boolean valid(String[] p) {
    return p.length == 6
        && p[0].equals("xiaoban")
        && p[1].equals("2")
        && validHost(p[2])
        && p[3].matches("[0-9a-f]{32}")
        && p[4].matches("[0-9a-f]{64}")
        && p[5].matches("[0-9a-f]{64}");
  }

  Relay(String[] p) throws IOException {
    if (!valid(p)) throw new IOException();
    room = p[3];
    byte[] bytes = new byte[32];
    for (int i = 0; i < 32; i++)
      bytes[i] = (byte) Integer.parseInt(p[5].substring(2 * i, 2 * i + 2), 16);
    key = new SecretKeySpec(bytes, "AES");
  }

  private Cipher cipher(int mode, byte[] iv, String direction) throws Exception {
    Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
    c.init(mode, key, new GCMParameterSpec(128, iv, 0, 12));
    c.updateAAD(
        ("xiaoban:2:" + room + ":" + id + ":" + direction).getBytes(StandardCharsets.UTF_8));
    return c;
  }

  JSONObject seal(String path, JSONObject data) throws Exception {
    JSONObject payload =
        new JSONObject()
            .put("op", path.equals("/pair") ? "pair" : "ask")
            .put("at", System.currentTimeMillis());
    if (path.equals("/ask")) payload.put("text", data.getString("text"));
    byte[] iv = new byte[12];
    new SecureRandom().nextBytes(iv);
    byte[] encrypted =
        cipher(Cipher.ENCRYPT_MODE, iv, "request")
            .doFinal(payload.toString().getBytes(StandardCharsets.UTF_8));
    byte[] box = new byte[12 + encrypted.length];
    System.arraycopy(iv, 0, box, 0, 12);
    System.arraycopy(encrypted, 0, box, 12, encrypted.length);
    return new JSONObject()
        .put("id", id)
        .put("room", room)
        .put("box", Base64.encodeToString(box, Base64.NO_WRAP));
  }

  JSONObject open(JSONObject reply) throws Exception {
    byte[] box = Base64.decode(reply.getString("box"), Base64.NO_WRAP);
    if (box.length < 30) throw new IOException();
    byte[] bytes = cipher(Cipher.DECRYPT_MODE, box, "reply").doFinal(box, 12, box.length - 12);
    return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
  }
}
