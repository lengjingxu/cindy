package app.cindy.xiaoban;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.cert.*;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.*;
import org.json.JSONObject;

final class Gateway {
  static final String KEY = "xiaoban.voice.v1";

  static SharedPreferences prefs(Context c) {
    return c.getSharedPreferences("companion", 0);
  }

  static boolean paired(Context c) {
    return prefs(c).contains("link");
  }

  static void forget(Context c) {
    prefs(c).edit().remove("link").apply();
  }

  static class Problem extends IOException {
    Problem(String s) {
      super(s);
    }
  }

  private static SecretKey deviceKey() throws Exception {
    KeyStore store = KeyStore.getInstance("AndroidKeyStore");
    store.load(null);
    if (store.containsAlias(KEY)) return (SecretKey) store.getKey(KEY, null);
    KeyGenerator g = KeyGenerator.getInstance("AES", "AndroidKeyStore");
    g.init(
        new KeyGenParameterSpec.Builder(
                KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build());
    return g.generateKey();
  }

  static String[] validate(String qr) throws Problem {
    String[] p = qr.split(":", -1);
    if (!Relay.valid(p)) {
      if (p.length != 6
          || !p[0].equals("xiaoban")
          || !p[1].equals("1")
          || !p[2].matches("(10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.)[\\d.]+")
          || p[2].split("\\.", -1).length != 4
          || !p[3].matches("[0-9]{1,5}")
          || !p[4].matches("[0-9a-f]{64}")
          || !p[5].matches("[0-9a-f]{48}")) throw new Problem("请使用伙伴网关生成的小伴配对码");
      if (Integer.parseInt(p[3]) < 1 || Integer.parseInt(p[3]) > 65535) throw new Problem("端口无效");
      for (String octet : p[2].split("\\."))
        if (!octet.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(octet) > 255)
          throw new Problem("地址无效");
    }
    return p;
  }

  static void pair(Context ctx, String qr) throws Exception {
    String[] p = validate(qr);
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.ENCRYPT_MODE, deviceKey());
    String token = new Gateway().request(p, "/pair", new JSONObject()).getString("token");
    if (!token.matches("[a-f0-9]{64}")) throw new IOException();
    p[5] = token;
    byte[] encrypted = cipher.doFinal(String.join(":", p).getBytes(StandardCharsets.UTF_8));
    String value =
        Base64.encodeToString(cipher.getIV(), 2) + "." + Base64.encodeToString(encrypted, 2);
    if (!prefs(ctx).edit().putString("link", value).commit()) throw new IOException();
  }

  String ask(Context ctx, String text) throws Exception {
    String[] box = prefs(ctx).getString("link", "").split("\\.");
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(
        Cipher.DECRYPT_MODE, deviceKey(), new GCMParameterSpec(128, Base64.decode(box[0], 2)));
    String[] p =
        new String(cipher.doFinal(Base64.decode(box[1], 2)), StandardCharsets.UTF_8).split(":");
    return request(
            p, "/ask", new JSONObject().put("id", UUID.randomUUID().toString()).put("text", text))
        .getString("text");
  }

  private volatile HttpsURLConnection active;

  void cancel() {
    HttpsURLConnection c = active;
    if (c != null) c.disconnect();
  }

  private JSONObject request(String[] p, String path, JSONObject data) throws Exception {
    Relay relay = p[1].equals("2") ? new Relay(p) : null;
    SSLContext tls = SSLContext.getInstance("TLS");
    // Trust exactly the certificate fingerprint in the QR. The platform still checks IP SAN.
    if (relay == null)
      tls.init(
          null,
          new TrustManager[] {
            new X509TrustManager() {
              public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
              }

              public void checkClientTrusted(X509Certificate[] c, String s)
                  throws CertificateException {
                throw new CertificateException();
              }

              public void checkServerTrusted(X509Certificate[] chain, String s)
                  throws CertificateException {
                if (chain == null || chain.length == 0) throw new CertificateException();
                chain[0].checkValidity();
                try {
                  byte[] bytes = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                  StringBuilder hex = new StringBuilder();
                  for (byte b : bytes) hex.append(String.format(Locale.ROOT, "%02x", b & 255));
                  if (!p[4].contentEquals(hex)) throw new CertificateException();
                } catch (NoSuchAlgorithmException e) {
                  throw new CertificateException(e);
                }
              }
            }
          },
          null);
    HttpsURLConnection c =
        (HttpsURLConnection)
            new URL("https://" + p[2] + (relay != null ? "/v2/send" : ":" + p[3] + path))
                .openConnection(Proxy.NO_PROXY);
    active = c;
    try {
      if (relay == null) c.setSSLSocketFactory(tls.getSocketFactory());
      c.setInstanceFollowRedirects(false);
      c.setUseCaches(false);
      c.setConnectTimeout(6500);
      c.setReadTimeout(path.equals("/pair") ? 9000 : 187000);
      c.setRequestMethod("POST");
      c.setDoOutput(true);
      c.setRequestProperty("Authorization", "Bearer " + (relay == null ? p[5] : p[4]));
      c.setRequestProperty("Content-Type", "application/json");
      byte[] payload =
          (relay == null ? data : relay.seal(path, data))
              .toString()
              .getBytes(StandardCharsets.UTF_8);
      c.setFixedLengthStreamingMode(payload.length);
      try (OutputStream out = c.getOutputStream()) {
        out.write(payload);
      }
      int code = c.getResponseCode();
      if (code == 503) throw new Problem("电脑网关未连接，请稍后再试。");
      if (code == 400 && relay != null) throw new Problem("请求无效，请检查手机和电脑时间。");
      if (code == 423) throw new Problem("网关还没有给这台设备授权。");
      if (code == 403) throw new Problem("配对已失效，请重新扫码。");
      if (code == 504) throw new Problem("伙伴没有及时回答。");
      if (code == 409) throw new Problem("上一个问题还在处理中。");
      if (code != 200) throw new IOException();
      try (InputStream in = c.getInputStream()) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[2048];
        for (int n; (n = in.read(buf)) != -1; ) {
          if (out.size() + n > (relay == null ? 16384 : 34000)) throw new IOException();
          out.write(buf, 0, n);
        }
        JSONObject response = new JSONObject(out.toString("UTF-8"));
        return relay == null ? response : relay.open(response);
      }
    } finally {
      active = null;
      c.disconnect();
    }
  }
}
