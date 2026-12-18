package com.orange.screencapture;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final int REQUEST_MEDIA_PROJECTION = 1001;
    private EditText etServer, etRoom;
    private Button btnToggle;
    private TextView tvStatus;
    private boolean isStreaming = false;
    private SharedPreferences prefs;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = getSharedPreferences("orange_capture", Context.MODE_PRIVATE);
        etServer = findViewById(R.id.et_server);
        etRoom = findViewById(R.id.et_room);
        btnToggle = findViewById(R.id.btn_toggle);
        tvStatus = findViewById(R.id.tv_status);
        etServer.setText(prefs.getString("server", "https://123.57.178.213:8443"));
        etRoom.setText(prefs.getString("room", "live"));
        btnToggle.setOnClickListener(v -> {
            if (isStreaming) {
                stopStreaming();
            } else {
                requestScreenCapture();
            }
        });
    }

    private void requestScreenCapture() {
        MediaProjectionManager mgr = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mgr.createScreenCaptureIntent(), REQUEST_MEDIA_PROJECTION);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_MEDIA_PROJECTION && resultCode == RESULT_OK && data != null) {
            String server = etServer.getText().toString().trim();
            String room = etRoom.getText().toString().trim();
            prefs.edit().putString("server", server).putString("room", room).apply();
            Intent svc = new Intent(this, ScreenCaptureService.class);
            svc.putExtra("resultCode", resultCode);
            svc.putExtra("data", data);
            svc.putExtra("server", server);
            svc.putExtra("room", room);
            startForegroundService(svc);
            isStreaming = true;
            btnToggle.setText("停止推流");
            tvStatus.setText("状态：推流中...");
        } else {
            tvStatus.setText("状态：用户取消授权");
        }
    }

    private void stopStreaming() {
        stopService(new Intent(this, ScreenCaptureService.class));
        isStreaming = false;
        btnToggle.setText("开始推流");
        tvStatus.setText("状态：已停止");
    }
}
