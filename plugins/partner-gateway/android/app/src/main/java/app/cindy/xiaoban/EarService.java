package app.cindy.xiaoban;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.*;
import android.media.*;
import android.os.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;

public final class EarService extends Service {
  enum State {
    REST("已暂停"),
    START("准备中"),
    READY("等待唤醒"),
    HEAR("正在听"),
    THINK("正在想"),
    SAY("正在回答"),
    ERROR("需要关注");
    final String label;

    State(String s) {
      label = s;
    }
  }

  static volatile State state = State.REST;
  static volatile float level;
  static volatile String problem = "", lastReply = "";
  static volatile EarService current;
  static final String PAUSE = "pause", TAP = "tap";
  private static final String CHANNEL = "listen";
  private final AtomicBoolean tap = new AtomicBoolean();
  private final Gateway gateway = new Gateway();
  private volatile boolean stopped;
  private Thread thread;
  private PowerManager.WakeLock lock;
  private final Handler main = new Handler(Looper.getMainLooper());

  @Override
  public IBinder onBind(Intent i) {
    return null;
  }

  @Override
  public void onCreate() {
    super.onCreate();
    current = this;
    getSystemService(NotificationManager.class)
        .createNotificationChannel(
            new NotificationChannel(CHANNEL, "麦克风状态", NotificationManager.IMPORTANCE_LOW));
  }

  private Notification notice(State next) {
    PendingIntent open =
        PendingIntent.getActivity(
            this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    PendingIntent stop =
        PendingIntent.getService(
            this,
            1,
            new Intent(this, EarService.class).setAction(PAUSE),
            PendingIntent.FLAG_IMMUTABLE);
    return new Notification.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.notice)
        .setContentTitle("小伴 · " + next.label)
        .setContentText("长按小脸可更改唤醒词与配对")
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .setContentIntent(open)
        .addAction(new Notification.Action.Builder(null, "停止监听", stop).build())
        .build();
  }

  private void change(State next) {
    if (stopped || current != this) return;
    state = next;
    main.post(
        () -> {
          if (!stopped && current == this && state == next)
            getSystemService(NotificationManager.class).notify(17, notice(next));
        });
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (intent == null
        || PAUSE.equals(intent.getAction())
        || checkSelfPermission(Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED) {
      Gateway.prefs(this).edit().putBoolean("paused", true).apply();
      stopSelf();
      return START_NOT_STICKY;
    }
    if (TAP.equals(intent.getAction()) && state == State.READY) tap.set(true);
    if (thread != null) return START_NOT_STICKY;
    state = State.START;
    problem = "";
    if (Build.VERSION.SDK_INT >= 30)
      startForeground(17, notice(state), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
    else startForeground(17, notice(state));
    lock =
        getSystemService(PowerManager.class)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "xiaoban:listen");
    lock.setReferenceCounted(false);
    keepListening();
    thread = new Thread(this::listen, "xiaoban-audio");
    thread.start();
    return START_NOT_STICKY;
  }

  private long nextRenewal;

  // Let a stalled audio loop release the CPU even if the service hasn't been destroyed.
  private synchronized void keepListening() {
    long now = SystemClock.elapsedRealtime();
    if (stopped || now < nextRenewal) return;
    lock.acquire(10 * 60 * 1000L);
    nextRenewal = now + 5 * 60 * 1000L;
  }

  private AudioRecord microphone() {
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
        != PackageManager.PERMISSION_GRANTED) {
      throw new SecurityException();
    }
    int min =
        AudioRecord.getMinBufferSize(
            Voice.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
    AudioRecord mic =
        new AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            Voice.RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            Math.max(32000, min * 2));
    if (mic.getState() != AudioRecord.STATE_INITIALIZED) {
      mic.release();
      throw new IllegalStateException();
    }
    return mic;
  }

  private void listen() {
    String phrases = Gateway.prefs(this).getString("words", Voice.DEFAULT);
    try (Voice engine = new Voice(this, phrases);
        Speaker speaker = new Speaker(this)) {
      if (stopped) return;
      AudioRecord mic = microphone();
      try {
        short[] frame = new short[1280];
        while (!stopped) {
          engine.reset();
          tap.set(false);
          level = 0;
          mic.startRecording();
          if (mic.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING)
            throw new IllegalStateException();
          change(State.READY);
          long start = 0, lastSound = 0;
          String question = null;
          while (!stopped) {
            int n = mic.read(frame, 0, frame.length);
            keepListening();
            if (n <= 0) throw new IllegalStateException();
            boolean was = engine.awake();
            if (tap.getAndSet(false) && !was) engine.wake();
            question = engine.feed(frame, n);
            if (!engine.awake()) continue;
            long now = SystemClock.elapsedRealtime();
            if (!was) {
              change(State.HEAR);
              start = lastSound = now;
            }
            long power = 0;
            for (int i = 0; i < n; i++) power += (long) frame[i] * frame[i];
            float rms = (float) Math.sqrt(power / (double) n);
            level = level * .52f + Math.min(1, rms / 2000f) * .48f;
            if (rms > 360) lastSound = now;
            if (question != null) break;
            if (now - start > 20000 || now - lastSound > 6500) {
              question = engine.last();
              break;
            }
          }
          mic.stop();
          level = 0;
          if (stopped) return;
          if (question == null || question.isEmpty()) continue;
          change(State.THINK);
          String answer;
          long began = SystemClock.elapsedRealtime();
          try {
            answer = Gateway.paired(this) ? gateway.ask(this, question) : local(question);
          } catch (Gateway.Problem e) {
            answer = e.getMessage();
          } catch (Exception e) {
            answer = "没有连上伙伴网关，请检查电脑和手机的局域网连接。";
          }
          if (stopped) return;
          Thread.sleep(Math.max(0, 420 - (SystemClock.elapsedRealtime() - began)));
          lastReply = answer;
          problem = "";
          try {
            speaker.say(answer, () -> change(State.SAY));
          } catch (RuntimeException e) {
            problem = "未能朗读，请长按查看回复";
            change(State.SAY);
            Thread.sleep(4000);
          }
          Thread.sleep(420);
        }
      } finally {
        mic.release();
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (Exception | LinkageError e) {
      if (!stopped && current == this) {
        problem = state == State.START ? "启动失败，请检查存储空间和麦克风权限" : "麦克风不可用，请检查权限和设备占用";
        state = State.ERROR;
        stopSelf();
      }
    }
  }

  static String local(String question) {
    LocalDateTime now = LocalDateTime.now();
    if (question.contains("几点") || question.contains("时间"))
      return now.format(DateTimeFormatter.ofPattern("现在是H点mm分。", Locale.CHINA));
    if (question.contains("日期")
        || question.contains("几号")
        || question.contains("星期")
        || question.contains("周几"))
      return now.format(DateTimeFormatter.ofPattern("今天是M月d日，EEEE。", Locale.CHINA));
    if (question.contains("晚安")) return "晚安，好好休息。我在这里。";
    if (question.contains("早上好") || question.contains("早安")) return "早安，今天也一起加油吧。";
    if (question.contains("笑话")) return "小猫开了一家甜品店，它的招牌叫，喵不可言。";
    if (question.contains("你好") || question.contains("在吗") || question.contains("你是谁"))
      return "你好，我是小伴，我在听。";
    if (question.contains("谢谢")) return "不用客气，能帮上忙我很开心。";
    return "现在是本地模式，可以问我时间或日期。长按小脸配对后，就能和伙伴聊天了。";
  }

  @Override
  public void onDestroy() {
    stopped = true;
    if (current == this) {
      current = null;
      if (state != State.ERROR) state = State.REST;
    }
    if (thread != null) thread.interrupt();
    new Thread(gateway::cancel, "xiaoban-cancel").start();

    synchronized (this) {
      if (lock != null && lock.isHeld()) lock.release();
    }
    stopForeground(STOP_FOREGROUND_REMOVE);
    super.onDestroy();
  }
}
