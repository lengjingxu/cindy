package app.cindy.xiaoban;

import static app.cindy.xiaoban.EarService.State;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.os.*;
import android.view.*;
import android.widget.*;

public final class MainActivity extends Activity {
  private FaceView face;
  private SharedPreferences prefs;
  private boolean permissionPending;
  private AlertDialog menu;
  private static final int MIC = 21;

  @Override
  public void onCreate(Bundle saved) {
    super.onCreate(saved);
    prefs = Gateway.prefs(this);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    face = new FaceView(this);
    face.setOnLongClickListener(
        v -> {
          settings();
          return true;
        });
    face.setOnClickListener(
        v -> {
          if (EarService.state == State.READY) run(true);
          else if (EarService.state == State.REST || EarService.state == State.ERROR) run(false);
        });
    setContentView(face);
    if (!prefs.getBoolean("intro", false)) {
      new AlertDialog.Builder(this)
          .setTitle("你好，我是小伴")
          .setMessage(
              "叫我“你好小艾”或“土地土地”，看到眼睛睁大就可以说话。长按小脸可以配对和暂停。\n\n"
                  + "开启后，即使切到后台也会使用麦克风。待机识别在本机完成，不保存录音。配对后，唤醒后的提问文字会发给电脑上的伙伴并保留在对话记录中。")
          .setPositiveButton(
              "开启陪伴",
              (d, b) -> {
                prefs.edit().putBoolean("intro", true).apply();
                run(false);
              })
          .setNegativeButton("暂不开启", (d, b) -> finish())
          .setCancelable(false)
          .show();
    }
  }

  @Override
  public void onResume() {
    super.onResume();
    face.invalidate();
    if (prefs.getBoolean("intro", false)
        && !prefs.getBoolean("paused", false)
        && EarService.current == null
        && EarService.state != State.ERROR
        && !permissionPending) run(false);
  }

  @Override
  public void onWindowFocusChanged(boolean focus) {
    super.onWindowFocusChanged(focus);
    if (focus) {
      if (Build.VERSION.SDK_INT >= 30) {
        WindowInsetsController wc = getWindow().getInsetsController();
        wc.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        wc.hide(WindowInsets.Type.systemBars());
      } else face.setSystemUiVisibility(5894);
      face.invalidate();
    }
  }

  private void run(boolean manual) {
    if (permissionPending) return;
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
        != PackageManager.PERMISSION_GRANTED) {
      permissionPending = true;
      requestPermissions(
          Build.VERSION.SDK_INT >= 33
              ? new String[] {
                Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS
              }
              : new String[] {Manifest.permission.RECORD_AUDIO},
          MIC);
      return;
    }
    prefs.edit().putBoolean("paused", false).apply();
    Intent intent = new Intent(this, EarService.class);
    if (manual) intent.setAction(EarService.TAP);
    try {
      startForegroundService(intent);
    } catch (RuntimeException ex) {
      EarService.problem = "无法开始监听，轻触小脸重试";
      EarService.state = State.ERROR;
    }
  }

  @Override
  public void onRequestPermissionsResult(int code, String[] names, int[] result) {
    super.onRequestPermissionsResult(code, names, result);
    if (code != MIC) return;
    permissionPending = false;
    if (result.length > 0 && result[0] == PackageManager.PERMISSION_GRANTED) run(false);
    else {
      prefs.edit().putBoolean("paused", true).apply();
      EarService.problem = "需要麦克风权限，轻触重试，长按设置";
      EarService.state = State.ERROR;
    }
  }

  private void pause() {
    prefs.edit().putBoolean("paused", true).apply();
    stopService(new Intent(this, EarService.class));
  }

  private void settings() {
    if (menu != null && menu.isShowing()) return;
    boolean running = EarService.current != null, paired = Gateway.paired(this);
    LinearLayout content = new LinearLayout(this);
    content.setOrientation(LinearLayout.VERTICAL);
    int pad = (int) (22 * getResources().getDisplayMetrics().density);
    content.setPadding(pad, 12, pad, 0);
    TextView status = new TextView(this);
    status.setText(
        getString(
            R.string.status,
            (paired ? "已配对 · 唤醒后转交伙伴" : "本地模式 · 可问时间、日期或打招呼"),
            EarService.state.label,
            EarService.problem.isEmpty() ? "" : " · " + EarService.problem));
    content.addView(status);
    EditText input = new EditText(this);
    input.setText(prefs.getString("words", Voice.DEFAULT));
    input.setSingleLine(true);
    input.setHint("唤醒词，用逗号分开");
    input.setContentDescription("唤醒词");
    content.addView(input);
    Button toggle = new Button(this);
    toggle.setText(running ? "停止监听" : "开始监听");
    toggle.setOnClickListener(
        v -> {
          menu.dismiss();
          if (running) pause();
          else run(false);
        });
    content.addView(toggle);
    Button link = new Button(this);
    link.setText(paired ? "解除设备配对" : "扫码配对伙伴网关");
    link.setOnClickListener(
        v -> {
          if (!paired) {
            menu.dismiss();
            stopService(new Intent(this, EarService.class));
            startActivity(new Intent(this, PairActivity.class));
          } else
            new AlertDialog.Builder(this)
                .setTitle("解除设备配对？")
                .setMessage("手机将删除设备凭据并暂停监听。可在电脑的伙伴网关中断开此设备。")
                .setNegativeButton("取消", null)
                .setPositiveButton(
                    "解除",
                    (dialog, b) -> {
                      pause();
                      Gateway.forget(this);
                      menu.dismiss();
                    })
                .show();
        });
    content.addView(link);
    if (!paired) {
      Button code = new Button(this);
      code.setText("输入配对码");
      code.setOnClickListener(
          v -> {
            menu.dismiss();
            stopService(new Intent(this, EarService.class));
            startActivity(new Intent(this, PairActivity.class).putExtra("manual", true));
          });
      content.addView(code);
    }
    if (!EarService.lastReply.isEmpty()) {
      TextView last = new TextView(this);
      last.setText(getString(R.string.last, EarService.lastReply));
      last.setTextIsSelectable(true);
      content.addView(last);
    }
    ScrollView scroll = new ScrollView(this);
    scroll.addView(content);
    menu =
        new AlertDialog.Builder(this)
            .setView(scroll)
            .setTitle("小伴 · 长按设置")
            .setNegativeButton("关闭", null)
            .setPositiveButton("保存唤醒词", null)
            .create();
    menu.show();
    menu.getButton(AlertDialog.BUTTON_POSITIVE)
        .setOnClickListener(
            v -> {
              String words = input.getText().toString().trim();
              if (!words.matches("[一-龥]{3,8}([，、, ]+[一-龥]{3,8}){0,3}")) {
                input.setError("每个词 3 到 8 个汉字，最多四个词");
                return;
              }
              prefs.edit().putString("words", words).apply();
              menu.dismiss();
              if (running) {
                stopService(new Intent(this, EarService.class));
                face.postDelayed(
                    () -> {
                      if (hasWindowFocus() && !prefs.getBoolean("paused", false)) run(false);
                    },
                    350);
              }
            });
  }
}
