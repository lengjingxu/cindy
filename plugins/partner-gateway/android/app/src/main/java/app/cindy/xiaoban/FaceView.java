package app.cindy.xiaoban;

import static app.cindy.xiaoban.EarService.State;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.*;
import android.os.SystemClock;
import android.view.View;

final class FaceView extends View {
  private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
  private final Path path = new Path();
  private static final int CREAM = 0xffffefd5, PEACH = 0xffffa482;
  private State shown;
  private float attention, thinking, talking, rest, bright = 1;
  private long previous;
  private float blinkAt = 3.7f;
  private final long zero = SystemClock.uptimeMillis();
  private final float density;

  FaceView(Context c) {
    super(c);
    density = getResources().getDisplayMetrics().density;
    setBackgroundColor(Color.BLACK);
    setFocusable(true);
    setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
    paint.setStrokeCap(Paint.Cap.ROUND);
    setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
  }

  private static float sin(float x) {
    return (float) Math.sin(x);
  }

  private void fill(int color, float alpha) {
    paint.setStyle(Paint.Style.FILL);
    paint.setColor(color);
    paint.setAlpha(Math.min(255, Math.max(0, (int) (255 * alpha))));
  }

  private void arc(Canvas c, float x, float y, float r, float h, float w) {
    path.reset();
    path.moveTo(x - r, y);
    path.quadTo(x, y + h, x + r, y);
    paint.setStyle(Paint.Style.STROKE);
    paint.setStrokeWidth(w);
    c.drawPath(path, paint);
  }

  @Override
  protected void onDraw(Canvas c) {
    State state = EarService.state;
    long now = SystemClock.uptimeMillis();
    boolean animate = ValueAnimator.areAnimatorsEnabled();
    float a =
        animate && previous != 0 ? 1 - (float) Math.exp(-Math.max(1, now - previous) / 85.0) : 1;
    previous = now;
    if (state != shown) {
      shown = state;
      setContentDescription("小伴，" + state.label + "，长按进入设置");
    }
    attention += ((state == State.HEAR ? 1 : 0) - attention) * a;
    thinking += ((state == State.THINK || state == State.START ? 1 : 0) - thinking) * a;
    talking += ((state == State.SAY ? 1 : 0) - talking) * a;
    rest += ((state == State.REST || state == State.ERROR ? 1 : 0) - rest) * a;
    bright += ((state == State.READY ? .83f : 1) - bright) * a;
    float time = animate ? (now - zero) * .001f : 0;
    if (time > blinkAt + .21f) blinkAt = time + 3.5f + (float) Math.random() * 3.4f;
    float blink = 1 - Math.min(1, Math.abs((time - blinkAt) / .115f));
    float v = attention * EarService.level;
    int w = getWidth(), h = getHeight();
    float scale = Math.min(w / 361f, h / 272f);
    c.save();
    c.translate(w * .50f, h * .478f);
    c.scale(scale, scale);
    c.translate(
        6 * sin(time * .119f) + thinking * 8,
        4 * sin(time * .162f) + 2.6f * sin(time * 1.52f) - attention * 5 - thinking * 12);
    c.rotate(-4 * thinking);
    float glance = sin(time * .71f) * 2.4f + thinking * 9;
    float radius = 23 + attention * 7 + v * 3 + talking * 1.3f;
    for (int side = -1; side <= 1; side += 2) {
      float x = side * 88, y = -20;
      fill(PEACH, (.46f + .35f * attention + .22f * talking) * (1 - rest * .72f));
      c.drawOval(x + side * 15 - 15, y + 36, x + side * 15 + 15, y + 44 + v * 3, paint);
      fill(CREAM, bright * (1 - rest * .42f));
      float ry = radius * (1 - blink) * (1 - rest);
      if (ry < 3.8f) arc(c, x + glance, y, 20, rest * 10, 6);
      else c.drawOval(x + glance - radius, y - ry, x + glance + radius, y + ry, paint);
    }
    float smile = (1 - talking) * (1 - thinking) * (1 - attention);
    if (smile > .01f) {
      fill(CREAM, smile * bright * (1 - rest * .36f));
      arc(c, 0, 23, 23, 25 - 20 * rest, 7);
    }
    if (attention > .01f) {
      fill(CREAM, attention);
      c.drawOval(-7, 22 - v * 3, 7, 38 + v * 3, paint);
      for (int i = -2; i <= 2; i++) {
        float f = 2.4f + v * (1 - Math.abs(i) * .22f) * (7 + 6 * sin(time * 16 + i * 2));
        fill(PEACH, attention * (1 - Math.abs(i) * .18f));
        c.drawRoundRect(i * 11 - 2.7f, 73 - f, i * 11 + 2.7f, 73 + f, 3, 3, paint);
      }
    }
    if (thinking > .01f)
      for (int i = -1; i <= 1; i++) {
        float t = .5f + .5f * sin(time * 5 - 1.5f * i);
        fill(CREAM, thinking * (.38f + .62f * t));
        c.drawCircle(i * 16, 32 - 6 * t, 4.3f + t, paint);
      }
    if (talking > .01f) {
      float high = 15 + 7 * sin(time * 17) + 5 * sin(time * 8 + 1) + 3 * sin(time * 27);
      fill(CREAM, talking);
      path.reset();
      path.moveTo(-25, 19);
      path.quadTo(0, 23, 25, 19);
      path.cubicTo(25, 29 + high, -25, 29 + high, -25, 19);
      c.drawPath(path, paint);
    }
    c.restore();
    if (state == State.ERROR || (state == State.SAY && !EarService.problem.isEmpty())) {
      String caption = state == State.ERROR ? EarService.problem : EarService.lastReply;
      fill(CREAM, 1);
      paint.setTextSize(16 * density);
      paint.setTextAlign(Paint.Align.CENTER);
      float top = h * .73f;
      String line = "";
      for (int i = 0; i < caption.length() && top < h - 28 * density; i++) {
        if (paint.measureText(line + caption.charAt(i)) > w * .84f) {
          c.drawText(line, w * .5f, top, paint);
          line = "";
          top += 24 * density;
        }
        line += caption.charAt(i);
      }
      c.drawText(line, w * .5f, top, paint);
    }
    if (isShown())
      postInvalidateDelayed(!animate ? 180 : state == State.READY || state == State.REST ? 48 : 24);
  }
}
