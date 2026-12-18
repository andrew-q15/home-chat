package com.orange.screencapture;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.net.URISyntaxException;
import java.nio.ByteBuffer;
import java.util.Timer;
import java.util.TimerTask;

import io.socket.client.IO;
import io.socket.client.Socket;

public class ScreenCaptureService extends Service {
    private static final String CHANNEL_ID = "screen_capture_channel";
    private static final int NOTIF_ID = 1001;
    private static final int FPS = 5;
    private static final int JPEG_QUALITY = 60;
    private static final int MAX_WIDTH = 720;

    private MediaProjection mediaProjection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private Socket socket;
    private Timer frameTimer;
    private Handler mainHandler;
    private String room;
    private volatile Bitmap latestFrame;
    private volatile boolean isCapturing = false;

    @Override
    public void onCreate() {
        super.onCreate();
        mainHandler = new Handler(Looper.getMainLooper());
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) { stopSelf(); return START_NOT_STICKY; }
        int resultCode = intent.getIntExtra("resultCode", -1);
        Intent data = intent.getParcelableExtra("data");
        String server = intent.getStringExtra("server");
        room = intent.getStringExtra("room");
        if (data == null || server == null || room == null) { stopSelf(); return START_NOT_STICKY; }

        startForeground(NOTIF_ID, buildNotification());
        connectSocket(server);
        startCapture(resultCode, data);
        return START_STICKY;
    }

    private void createNotificationChannel() {
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "屏幕推流", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Orange Screen Capture 正在推流");
        getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    private Notification buildNotification() {
        return new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("Orange Screen Capture")
                .setContentText("正在推流到房间: " + room)
                .setSmallIcon(android.R.drawable.ic_menu_camera)
                .setOngoing(true)
                .build();
    }

    private void connectSocket(String serverUrl) {
        try {
            IO.Options opts = IO.Options.builder()
                    .setAuth(null)
                    .build();
            socket = IO.socket(serverUrl, opts);
            socket.on(Socket.EVENT_CONNECT, args -> {
                JSONObject payload = new JSONObject();
                try { payload.put("room", room); } catch (Exception e) {}
                socket.emit("screen:host:start", payload);
            });
            socket.on(Socket.EVENT_CONNECT_ERROR, args -> {
                // log error silently
            });
            socket.connect();
        } catch (URISyntaxException e) {
            stopSelf();
        }
    }

    private void startCapture(int resultCode, Intent data) {
        MediaProjectionManager mgr = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        mediaProjection = mgr.getMediaProjection(resultCode, data);
        if (mediaProjection == null) { stopSelf(); return; }

        WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        DisplayMetrics dm = new DisplayMetrics();
        wm.getDefaultDisplay().getRealMetrics(dm);
        int width = dm.widthPixels;
        int height = dm.heightPixels;
        int density = dm.densityDpi;

        // Scale down for bandwidth
        float scale = Math.min(1f, (float) MAX_WIDTH / width);
        int captureW = (int) (width * scale);
        int captureH = (int) (height * scale);

        imageReader = ImageReader.newInstance(captureW, captureH, PixelFormat.RGBA_8888, 2);
        virtualDisplay = mediaProjection.createVirtualDisplay(
                "OrangeCapture", captureW, captureH, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(), null, mainHandler);

        isCapturing = true;
        frameTimer = new Timer();
        frameTimer.scheduleAtFixedRate(new TimerTask() {
            @Override
            public void run() {
                captureAndSend();
            }
        }, 0, 1000 / FPS);
    }

    private void captureAndSend() {
        if (!isCapturing || imageReader == null) return;
        Image image = imageReader.acquireLatestImage();
        if (image == null) return;
        try {
            Image.Plane[] planes = image.getPlanes();
            ByteBuffer buffer = planes[0].getBuffer();
            int pixelStride = planes[0].getPixelStride();
            int rowStride = planes[0].getRowStride();
            int rowPadding = rowStride - pixelStride * image.getWidth();
            Bitmap bmp = Bitmap.createBitmap(image.getWidth() + rowPadding / pixelStride, image.getHeight(), Bitmap.Config.ARGB_8888);
            bmp.copyPixelsFromBuffer(buffer);
            // Crop to actual size
            Bitmap cropped = Bitmap.createBitmap(bmp, 0, 0, image.getWidth(), image.getHeight());
            if (cropped != bmp) bmp.recycle();

            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            cropped.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, baos);
            String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
            cropped.recycle();

            if (socket != null && socket.connected()) {
                JSONObject frame = new JSONObject();
                try {
                    frame.put("room", room);
                    frame.put("data", b64);
                } catch (Exception e) {}
                socket.emit("screen:frame", frame);
            }
        } finally {
            image.close();
        }
    }

    @Override
    public void onDestroy() {
        isCapturing = false;
        if (frameTimer != null) { frameTimer.cancel(); frameTimer = null; }
        if (virtualDisplay != null) { virtualDisplay.release(); virtualDisplay = null; }
        if (imageReader != null) { imageReader.close(); imageReader = null; }
        if (mediaProjection != null) { mediaProjection.stop(); mediaProjection = null; }
        if (socket != null) { socket.disconnect(); socket.close(); socket = null; }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
