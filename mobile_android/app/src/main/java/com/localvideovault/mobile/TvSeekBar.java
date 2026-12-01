package com.localvideovault.mobile;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.view.MotionEvent;
import android.view.View;

import java.util.Locale;

/**
 * YouTube TV-style seek bar with animated bar thickness on D-Pad focus,
 * warm amber played track, buffered track, glowing thumb, and a floating
 * timestamp bubble that tracks the scrubber thumb without clipping edges.
 */
public class TvSeekBar extends View {
    public interface OnSeekListener {
        void onSeekTo(long positionMs);
    }

    private static final int COLOR_UNPLAYED = Color.argb(58, 255, 255, 255);
    private static final int COLOR_BUFFERED = Color.argb(115, 255, 255, 255);
    private static final int COLOR_ACCENT = Color.rgb(252, 163, 17);
    private static final int COLOR_ACCENT_LIGHT = Color.rgb(255, 208, 138);
    private static final int COLOR_HALO = Color.argb(95, 252, 163, 17);
    private static final int COLOR_BUBBLE_BG = Color.argb(236, 18, 20, 26);

    private final Paint trackPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bufferedPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint playedPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint haloPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint thumbPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bubbleBgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bubbleBorderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bubbleTextPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

    private final RectF trackRect = new RectF();
    private final RectF bufferedRect = new RectF();
    private final RectF playedRect = new RectF();
    private final RectF bubbleRect = new RectF();
    private final Paint.FontMetrics bubbleFontMetrics = new Paint.FontMetrics();

    private final float density;
    private final float scaledDensity;
    private long durationMs = 0L;
    private long positionMs = 0L;
    private long bufferedMs = 0L;
    private boolean scrubbing = false;
    private long scrubPositionMs = 0L;
    private String scrubDeltaLabel = "";
    private float focusFraction = 0f;
    private ValueAnimator focusAnimator;
    private OnSeekListener onSeekListener;
    private int lastGradientWidth = -1;

    public TvSeekBar(Context context) {
        super(context);
        android.util.DisplayMetrics dm = context.getResources().getDisplayMetrics();
        this.density = dm.density;
        this.scaledDensity = dm.scaledDensity;
        setFocusable(true);
        setFocusableInTouchMode(true);
        setClickable(true);

        trackPaint.setColor(COLOR_UNPLAYED);
        bufferedPaint.setColor(COLOR_BUFFERED);
        playedPaint.setColor(COLOR_ACCENT);
        haloPaint.setColor(COLOR_HALO);
        thumbPaint.setColor(Color.WHITE);

        bubbleBgPaint.setColor(COLOR_BUBBLE_BG);
        bubbleBorderPaint.setStyle(Paint.Style.STROKE);
        bubbleBorderPaint.setStrokeWidth(dp(1.5f));
        bubbleBorderPaint.setColor(COLOR_ACCENT);

        bubbleTextPaint.setColor(Color.WHITE);
        bubbleTextPaint.setTextSize(sp(13));
        bubbleTextPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        bubbleTextPaint.setTextAlign(Paint.Align.CENTER);
        bubbleTextPaint.getFontMetrics(bubbleFontMetrics);
    }

    public void setOnSeekListener(OnSeekListener listener) {
        this.onSeekListener = listener;
    }

    public void setDuration(long durationMs) {
        long safe = Math.max(0L, durationMs);
        if (this.durationMs != safe) {
            this.durationMs = safe;
            invalidate();
        }
    }

    public void setPosition(long positionMs) {
        long safe = Math.max(0L, positionMs);
        if (this.positionMs != safe) {
            this.positionMs = safe;
            invalidate();
        }
    }

    public void setBufferedPosition(long bufferedMs) {
        long safe = Math.max(0L, bufferedMs);
        if (this.bufferedMs != safe) {
            this.bufferedMs = safe;
            invalidate();
        }
    }

    public void setScrubPreview(boolean active, long previewPosMs, String deltaLabel) {
        long safePos = Math.max(0L, previewPosMs);
        String safeLabel = deltaLabel == null ? "" : deltaLabel;
        if (this.scrubbing != active || this.scrubPositionMs != safePos || !this.scrubDeltaLabel.equals(safeLabel)) {
            this.scrubbing = active;
            this.scrubPositionMs = safePos;
            this.scrubDeltaLabel = safeLabel;
            invalidate();
        }
    }

    public void animateFocusState(boolean focused) {
        if (focusAnimator != null) {
            focusAnimator.cancel();
        }
        focusAnimator = ValueAnimator.ofFloat(focusFraction, focused ? 1f : 0f);
        focusAnimator.setDuration(150L);
        focusAnimator.addUpdateListener(anim -> {
            focusFraction = (Float) anim.getAnimatedValue();
            invalidate();
        });
        focusAnimator.start();
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int width = MeasureSpec.getSize(widthMeasureSpec);
        int desiredHeight = Math.round(dp(62));
        int height = resolveSize(desiredHeight, heightMeasureSpec);
        setMeasuredDimension(width, height);
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        if (durationMs <= 0L) {
            return super.onTouchEvent(event);
        }
        float left = dp(12);
        float right = getWidth() - dp(12);
        if (right <= left) {
            return super.onTouchEvent(event);
        }
        float ratio = Math.max(0f, Math.min(1f, (event.getX() - left) / (right - left)));
        long targetMs = Math.round(ratio * durationMs);
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_MOVE) {
            scrubbing = true;
            scrubPositionMs = targetMs;
            scrubDeltaLabel = "";
            invalidate();
            return true;
        } else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            scrubbing = false;
            positionMs = targetMs;
            scrubDeltaLabel = "";
            invalidate();
            if (onSeekListener != null && action == MotionEvent.ACTION_UP) {
                onSeekListener.onSeekTo(targetMs);
            }
            return true;
        }
        return super.onTouchEvent(event);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) {
            return;
        }

        float insetX = dp(12);
        float trackLeft = insetX;
        float trackRight = Math.max(trackLeft + 1f, w - insetX);
        float trackWidth = trackRight - trackLeft;
        float barCenterY = h - dp(16);

        float barHeight = dp(5f + 3.5f * focusFraction);
        float barRadius = barHeight / 2f;

        trackRect.set(trackLeft, barCenterY - barRadius, trackRight, barCenterY + barRadius);
        canvas.drawRoundRect(trackRect, barRadius, barRadius, trackPaint);

        long activePos = scrubbing ? scrubPositionMs : positionMs;
        float playRatio = durationMs > 0L ? Math.max(0f, Math.min(1f, activePos / (float) durationMs)) : 0f;
        float bufRatio = durationMs > 0L ? Math.max(0f, Math.min(1f, bufferedMs / (float) durationMs)) : 0f;

        if (bufRatio > 0f) {
            bufferedRect.set(trackLeft, barCenterY - barRadius, trackLeft + trackWidth * bufRatio, barCenterY + barRadius);
            canvas.drawRoundRect(bufferedRect, barRadius, barRadius, bufferedPaint);
        }

        float thumbX = trackLeft + trackWidth * playRatio;
        if (playRatio > 0f) {
            if (lastGradientWidth != w) {
                lastGradientWidth = w;
                playedPaint.setShader(new LinearGradient(
                    trackLeft, 0f, trackRight, 0f,
                    COLOR_ACCENT, COLOR_ACCENT_LIGHT,
                    Shader.TileMode.CLAMP
                ));
            }
            playedRect.set(trackLeft, barCenterY - barRadius, Math.max(trackLeft + barHeight, thumbX), barCenterY + barRadius);
            canvas.drawRoundRect(playedRect, barRadius, barRadius, playedPaint);
        }

        // Glowing thumb on focus or scrub
        if (focusFraction > 0.05f || scrubbing) {
            float eff = scrubbing ? 1f : focusFraction;
            float haloRadius = dp(17f) * eff;
            haloPaint.setAlpha(Math.round(95 * eff));
            canvas.drawCircle(thumbX, barCenterY, haloRadius, haloPaint);
        }

        float thumbRadius = dp(5.5f + 4.5f * (scrubbing ? 1f : focusFraction));
        thumbPaint.setColor(focusFraction > 0.2f || scrubbing ? Color.WHITE : COLOR_ACCENT_LIGHT);
        canvas.drawCircle(thumbX, barCenterY, thumbRadius, thumbPaint);

        // Floating timestamp bubble directly above scrubber when focused or scrubbing
        if ((focusFraction > 0.2f || scrubbing) && durationMs > 0L) {
            String label = formatTime(activePos);
            if (scrubbing && !scrubDeltaLabel.isEmpty()) {
                label = label + "  " + scrubDeltaLabel;
            }
            float textWidth = bubbleTextPaint.measureText(label);
            float bubbleW = textWidth + dp(22);
            float bubbleH = dp(26);
            float bubbleLeft = Math.max(trackLeft, Math.min(trackRight - bubbleW, thumbX - bubbleW / 2f));
            float bubbleTop = dp(2);
            bubbleRect.set(bubbleLeft, bubbleTop, bubbleLeft + bubbleW, bubbleTop + bubbleH);

            float alphaFactor = scrubbing ? 1f : focusFraction;
            bubbleBgPaint.setAlpha(Math.round(236 * alphaFactor));
            bubbleBorderPaint.setAlpha(Math.round((scrubbing ? 255 : 140) * alphaFactor));
            bubbleTextPaint.setAlpha(Math.round(255 * alphaFactor));

            float corner = bubbleH / 2f;
            canvas.drawRoundRect(bubbleRect, corner, corner, bubbleBgPaint);
            canvas.drawRoundRect(bubbleRect, corner, corner, bubbleBorderPaint);

            float textY = bubbleRect.centerY() - (bubbleFontMetrics.ascent + bubbleFontMetrics.descent) / 2f;
            canvas.drawText(label, bubbleRect.centerX(), textY, bubbleTextPaint);
        }
    }

    public static String formatTime(long totalMs) {
        long safeSec = Math.max(0L, totalMs / 1000L);
        long hours = safeSec / 3600L;
        long minutes = (safeSec % 3600L) / 60L;
        long seconds = safeSec % 60L;
        if (hours > 0L) {
            return String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds);
        }
        return String.format(Locale.US, "%d:%02d", minutes, seconds);
    }

    private float dp(float value) {
        return value * density;
    }

    private float sp(float value) {
        return value * scaledDensity;
    }
}
