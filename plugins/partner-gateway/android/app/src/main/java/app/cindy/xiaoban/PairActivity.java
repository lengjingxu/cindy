package app.cindy.xiaoban;

import android.Manifest;
import android.app.*;
import android.content.pm.PackageManager;
import android.hardware.Camera;
import android.os.Bundle;
import android.text.InputType;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import com.google.zxing.*;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.util.Comparator;
import java.util.concurrent.*;

// Decode only in memory. No frame is saved or sent to the desktop.
@SuppressWarnings("deprecation")
public final class PairActivity extends Activity implements SurfaceHolder.Callback {
  private SurfaceView preview;
  private Camera camera;
  private boolean visible, ready, busy;
  private final ExecutorService worker = Executors.newSingleThreadExecutor();

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    if (getIntent().getBooleanExtra("manual", false)) {
      showManual();
      return;
    }
    preview = new SurfaceView(this);
    preview.getHolder().addCallback(this);
    setContentView(preview);
    if (!granted()) requestPermissions(new String[] {Manifest.permission.CAMERA}, 1);
    else hint("请扫描电脑上伙伴网关的小伴配对码");
  }

  private EditText codeField(String hint) {
    EditText field = new EditText(this);
    field.setHint(hint);
    field.setContentDescription(hint);
    field.setSingleLine(true);
    field.setSaveEnabled(false);
    field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
    field.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_ACTION_NEXT);
    field.setInputType(
        InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
    return field;
  }

  private void showManual() {
    LinearLayout box = new LinearLayout(this);
    box.setOrientation(LinearLayout.VERTICAL);
    int pad = (int) (22 * getResources().getDisplayMetrics().density);
    box.setPadding(pad, pad / 2, pad, 0);
    TextView guide = new TextView(this);
    guide.setText("输入电脑上显示的 5 组配对码，或粘贴完整配对信息。请只连接你信任的电脑。");
    box.addView(guide);
    EditText code = codeField("配对码");
    code.setTextSize(16);
    code.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_ACTION_DONE);
    box.addView(code);
    EditText domain = codeField("中转域名");
    domain.setText(BuildConfig.RELAY_HOST);
    domain.setTextSize(15);
    domain.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_ACTION_DONE);
    TextView hostLabel = new TextView(this);
    hostLabel.setText("中转域名");
    hostLabel.setPadding(0, pad / 2, 0, 0);
    box.addView(hostLabel);
    box.addView(domain);
    TextView status = new TextView(this);
    status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    status.setPadding(0, pad / 3, 0, 0);
    box.addView(status);
    ScrollView scroll = new ScrollView(this);
    scroll.addView(box);
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle("输入配对码")
            .setView(scroll)
            .setNegativeButton("取消", (d, i) -> finish())
            .setPositiveButton("配对", null)
            .setOnCancelListener(d -> finish())
            .create();
    dialog
        .getWindow()
        .setSoftInputMode(
            WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE
                | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    dialog.show();
    Button submit = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
    Button cancel = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
    submit.setOnClickListener(
        v -> {
          if (busy) return;
          String raw = code.getText().toString().trim();
          String qr;
          try {
            qr = Invite.parse(domain.getText().toString(), raw);
          } catch (Exception e) {
            status.setText(e instanceof Gateway.Problem ? e.getMessage() : "配对码格式有误，请检查后重试");
            code.requestFocus();
            return;
          }
          if (raw.startsWith("xiaoban:")) {
            dialog.dismiss();
            confirm(qr);
            return;
          }
          busy = true;
          code.setEnabled(false);
          domain.setEnabled(false);
          submit.setEnabled(false);
          cancel.setEnabled(false);
          dialog.setCancelable(false);
          status.setText("正在连接伙伴网关…");
          worker.execute(
              () -> {
                String failure = null;
                try {
                  Gateway.pair(this, qr);
                } catch (Gateway.Problem e) {
                  failure = "配对码无效或已过期，请核对配对码和域名，确认网关在线。";
                } catch (Exception e) {
                  failure = "连接失败，请检查网络和中转域名后重试。";
                }
                String error = failure;
                runOnUiThread(
                    () -> {
                      if (isFinishing() || isDestroyed()) return;
                      if (error == null) {
                        code.getText().clear();
                        dialog.dismiss();
                        hint("已配对，请在电脑上绑定专属话题并授权");
                        finish();
                        return;
                      }
                      busy = false;
                      code.setEnabled(true);
                      domain.setEnabled(true);
                      submit.setEnabled(true);
                      cancel.setEnabled(true);
                      dialog.setCancelable(true);
                      status.setText(error);
                      code.requestFocus();
                    });
              });
        });
    TextView.OnEditorActionListener action =
        (v, id, event) -> {
          if (id != EditorInfo.IME_ACTION_DONE) return false;
          submit.performClick();
          return true;
        };
    code.setOnEditorActionListener(action);
    domain.setOnEditorActionListener(action);
    code.requestFocus();
  }

  private boolean granted() {
    return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
  }

  private void hint(String s) {
    Toast.makeText(this, s, Toast.LENGTH_LONG).show();
  }

  @Override
  public void onRequestPermissionsResult(int code, String[] names, int[] values) {
    super.onRequestPermissionsResult(code, names, values);
    if (!granted()) {
      hint("扫码需要相机权限");
      finish();
    } else open();
  }

  @Override
  public void surfaceCreated(SurfaceHolder holder) {
    ready = true;
    open();
  }

  @Override
  public void surfaceChanged(SurfaceHolder holder, int format, int w, int h) {}

  @Override
  public void surfaceDestroyed(SurfaceHolder holder) {
    ready = false;
    closeCamera();
  }

  @Override
  protected void onResume() {
    super.onResume();
    visible = true;
    open();
  }

  @Override
  protected void onPause() {
    visible = false;
    closeCamera();
    super.onPause();
  }

  @Override
  protected void onDestroy() {
    worker.shutdownNow();
    super.onDestroy();
  }

  private void open() {
    if (!visible || !ready || busy || camera != null || !granted()) return;
    try {
      Camera.CameraInfo info = new Camera.CameraInfo();
      int id = 0;
      for (; id < Camera.getNumberOfCameras(); id++) {
        Camera.getCameraInfo(id, info);
        if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) break;
      }
      camera = Camera.open(id);
      Camera.Parameters p = camera.getParameters();
      Camera.Size size =
          p.getSupportedPreviewSizes().stream()
              .min(Comparator.comparingInt(s -> Math.abs(s.width - 1280)))
              .get();
      p.setPreviewSize(size.width, size.height);
      if (p.getSupportedFocusModes().contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
        p.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
      camera.setParameters(p);
      camera.setDisplayOrientation(
          (info.orientation - getWindowManager().getDefaultDisplay().getRotation() * 90 + 360)
              % 360);
      camera.setPreviewDisplay(preview.getHolder());
      camera.startPreview();
      read();
    } catch (Exception e) {
      closeCamera();
      hint("相机不可用，请检查相机权限和后置镜头");
      finish();
    }
  }

  private void closeCamera() {
    if (camera != null) {
      camera.setOneShotPreviewCallback(null);
      camera.release();
      camera = null;
    }
  }

  private void read() {
    if (camera == null || busy) return;
    camera.setOneShotPreviewCallback(
        (frame, c) -> {
          if (camera != c) return;
          Camera.Size size = c.getParameters().getPreviewSize();
          worker.execute(
              () -> {
                try {
                  LuminanceSource image =
                      new PlanarYUVLuminanceSource(
                          frame, size.width, size.height, 0, 0, size.width, size.height, false);
                  String qr =
                      new QRCodeReader()
                          .decode(new BinaryBitmap(new HybridBinarizer(image)))
                          .getText();
                  runOnUiThread(
                      () -> {
                        if (c == camera) confirm(qr);
                      });
                } catch (Exception e) {
                  preview.postDelayed(
                      () -> {
                        if (c == camera) read();
                      },
                      140);
                }
              });
        });
  }

  private void confirm(String qr) {
    String[] parts = qr.split(":", -1);
    if (!Relay.valid(parts)
        && (parts.length != 6
            || !qr.startsWith("xiaoban:1:")
            || !parts[2].matches("[0-9.]{7,15}"))) {
      hint("请使用伙伴网关生成的小伴配对码");
      finish();
      return;
    }
    busy = true;
    closeCamera();
    new AlertDialog.Builder(this)
        .setTitle("连接 " + parts[2] + "？")
        .setMessage("请确认配对码来自你的电脑。连接后，唤醒后的提问文字会发送到这台电脑，附近的人也能唤醒小伴。")
        .setCancelable(false)
        .setNegativeButton("取消", (d, b) -> finish())
        .setPositiveButton(
            "配对",
            (d, b) -> {
              worker.execute(
                  () -> {
                    String message;
                    try {
                      Gateway.pair(this, qr);
                      message = "已配对，请在电脑上绑定专属话题并授权";
                    } catch (Gateway.Problem e) {
                      message = e.getMessage();
                    } catch (Exception e) {
                      message = "未能配对，请检查网络和电脑网关并重新生成配对码";
                    }
                    String result = message;
                    runOnUiThread(
                        () -> {
                          if (!isDestroyed()) {
                            hint(result);
                            finish();
                          }
                        });
                  });
            })
        .show();
  }
}
