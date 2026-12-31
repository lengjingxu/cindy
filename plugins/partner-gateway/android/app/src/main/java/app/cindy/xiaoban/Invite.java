package app.cindy.xiaoban;

import java.nio.charset.StandardCharsets;
import java.util.Locale;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

final class Invite {
  private Invite() {}

  static String parse(String domain, String input) throws Exception {
    String raw = input.trim();
    if (raw.startsWith("xiaoban:")) {
      Gateway.validate(raw);
      return raw;
    }
    String host = domain.trim().toLowerCase(Locale.ROOT);
    if (!Relay.validHost(host)) throw new Gateway.Problem("请核对电脑上显示的中转域名");
    String code =
        raw.replaceAll("[\\s\\p{Z}\\-–—]", "")
            .toUpperCase(Locale.ROOT)
            .replace('O', '0')
            .replace('I', '1')
            .replace('L', '1');
    if (!code.matches("[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{20}"))
      throw new Gateway.Problem("请输入 5 组配对码，每组 4 位");
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(code.getBytes(StandardCharsets.US_ASCII), "HmacSHA256"));
    return String.join(
        ":",
        "xiaoban",
        "2",
        host,
        derive(mac, host, "room").substring(0, 32),
        derive(mac, host, "access"),
        derive(mac, host, "pair"));
  }

  private static String derive(Mac mac, String host, String label) {
    byte[] data =
        mac.doFinal(("xiaoban:invite:1:" + host + ":" + label).getBytes(StandardCharsets.US_ASCII));
    StringBuilder hex = new StringBuilder();
    for (byte b : data) hex.append(String.format(Locale.ROOT, "%02x", b & 255));
    return hex.toString();
  }
}
