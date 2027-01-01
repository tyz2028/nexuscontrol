package com.nexuscontrol.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.webkit.DownloadListener;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import android.net.http.SslError;

import java.net.HttpURLConnection;
import java.net.URL;

/**
 * NexusControl Android 客户端：
 * 1. 本地运行：通过内置 Node 运行时在本机直接跑服务端，手机即服务器。
 * 2. 连接远端：填写服务端地址后进入控制台，输入用户名与密码登录。
 */
public class MainActivity extends Activity {
    private static final int REQ_FILE = 1001;
    private static final int REQ_NOTIF = 1002;
    private WebView webView;
    private LinearLayout setupPanel;
    private ScrollView setupScroll;
    private LinearLayout localPane;
    private LinearLayout remotePane;
    private Button modeLocalBtn;
    private Button modeRemoteBtn;
    private EditText urlInput;
    private EditText localPortInput;
    private Switch lanSwitch;
    private TextView localStatus;
    private SharedPreferences prefs;
    private ValueCallback<Uri[]> fileCallback;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable pollRunnable = new Runnable() {
        @Override
        public void run() {
            updateLocalStatusText();
            if (pendingEnterLocal) {
                checkLocalReadyAndOpen();
            }
        }
    };
    private volatile boolean pendingEnterLocal = false;
    private int activeLocalPort = 8080;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = getSharedPreferences("nexus", MODE_PRIVATE);
        webView = findViewById(R.id.webview);
        setupPanel = findViewById(R.id.setup_panel);
        setupScroll = findViewById(R.id.setup_scroll);
        localPane = findViewById(R.id.local_pane);
        remotePane = findViewById(R.id.remote_pane);
        modeLocalBtn = findViewById(R.id.mode_local_btn);
        modeRemoteBtn = findViewById(R.id.mode_remote_btn);
        urlInput = findViewById(R.id.url_input);
        localPortInput = findViewById(R.id.local_port_input);
        lanSwitch = findViewById(R.id.lan_switch);
        localStatus = findViewById(R.id.local_status);

        configureWebView();

        localPortInput.setText(String.valueOf(prefs.getInt("local_port", 8080)));
        lanSwitch.setChecked(prefs.getBoolean("local_lan", false));

        findViewById(R.id.connect_btn).setOnClickListener(v -> connectRemote());
        modeLocalBtn.setOnClickListener(v -> showMode(true));
        modeRemoteBtn.setOnClickListener(v -> showMode(false));
        findViewById(R.id.local_start_btn).setOnClickListener(v -> startLocalAndEnter(true));
        findViewById(R.id.local_enter_btn).setOnClickListener(v -> {
            int p = readPort();
            activeLocalPort = p;
            checkLocalReadyAndOpen();
        });
        findViewById(R.id.perm_btn).setOnClickListener(v -> requestBackgroundPermissions());

        LocalRuntimeService.setStatusListener(status -> runOnUiThread(this::updateLocalStatusText));

        String savedUrl = prefs.getString("url", "");
        urlInput.setText(savedUrl);
        if (getIntent().getBooleanExtra("openSetup", false)) {
            showSetup();
        } else if (LocalRuntimeService.isRunning()) {
            activeLocalPort = prefs.getInt("local_port", 8080);
            checkLocalReadyAndOpen();
        } else if (!savedUrl.isEmpty() && prefs.getBoolean("last_remote", false)) {
            openUrl(savedUrl);
        } else {
            showSetup();
        }
    }

    private void configureWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
                if (scheme.equals("http") || scheme.equals("https")) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                Toast.makeText(MainActivity.this, "TLS 证书校验失败，已阻止连接", Toast.LENGTH_LONG).show();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(Intent.createChooser(params.createIntent(), "选择文件"), REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (ActivityNotFoundException ignored) {
                }
            }
        });
    }

    private int readPort() {
        try {
            int p = Integer.parseInt(localPortInput.getText().toString().trim());
            return Math.max(1024, Math.min(65535, p));
        } catch (Exception e) {
            return 8080;
        }
    }

    private void showMode(boolean local) {
        localPane.setVisibility(local ? View.VISIBLE : View.GONE);
        remotePane.setVisibility(local ? View.GONE : View.VISIBLE);
        modeLocalBtn.setBackgroundTintList(android.content.res.ColorStateList.valueOf(local ? 0xFF2679D8 : 0xFFE2E8F0));
        modeLocalBtn.setTextColor(local ? 0xFFFFFFFF : 0xFF334155);
        modeRemoteBtn.setBackgroundTintList(android.content.res.ColorStateList.valueOf(local ? 0xFFE2E8F0 : 0xFF2679D8));
        modeRemoteBtn.setTextColor(local ? 0xFF334155 : 0xFFFFFFFF);
    }

    private void connectRemote() {
        String raw = urlInput.getText().toString().trim();
        if (raw.isEmpty()) {
            Toast.makeText(this, "请输入服务器地址", Toast.LENGTH_SHORT).show();
            return;
        }
        if (!raw.startsWith("http://") && !raw.startsWith("https://")) raw = "http://" + raw;
        Uri parsed = Uri.parse(raw);
        if (parsed.getHost() == null || parsed.getHost().isEmpty()) {
            Toast.makeText(this, "服务器地址格式不正确", Toast.LENGTH_SHORT).show();
            return;
        }
        prefs.edit().putString("url", raw).putBoolean("last_remote", true).apply();
        openUrl(raw);
    }

    private void startLocalAndEnter(boolean openAfterReady) {
        requestNotificationPermissionIfNeeded();
        int port = readPort();
        boolean lan = lanSwitch.isChecked();
        prefs.edit().putInt("local_port", port).putBoolean("local_lan", lan).putBoolean("last_remote", false).apply();
        activeLocalPort = port;
        LocalRuntimeService.startService(this, port, lan, false);
        updateLocalStatusText();
        if (openAfterReady) {
            pendingEnterLocal = true;
            handler.removeCallbacks(pollRunnable);
            handler.postDelayed(pollRunnable, 1000);
            Toast.makeText(this, "正在启动手机内置运行时，首次启动需几秒解压环境…", Toast.LENGTH_LONG).show();
        }
    }

    private void checkLocalReadyAndOpen() {
        final int port = activeLocalPort;
        new Thread(() -> {
            boolean ok = false;
            try {
                URL u = new URL("http://127.0.0.1:" + port + "/healthz");
                HttpURLConnection conn = (HttpURLConnection) u.openConnection();
                conn.setConnectTimeout(1500);
                conn.setReadTimeout(1500);
                ok = conn.getResponseCode() == 200;
                conn.disconnect();
            } catch (Exception ignored) {}
            final boolean ready = ok;
            runOnUiThread(() -> {
                if (ready) {
                    pendingEnterLocal = false;
                    handler.removeCallbacks(pollRunnable);
                    openUrl("http://127.0.0.1:" + port);
                } else if (pendingEnterLocal) {
                    updateLocalStatusText();
                    handler.postDelayed(pollRunnable, 1500);
                }
            });
        }).start();
    }

    private void updateLocalStatusText() {
        localStatus.setText(LocalRuntimeService.getLastStatus());
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            try { requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF); } catch (Exception ignored) {}
        }
    }

    private void requestBackgroundPermissions() {
        requestNotificationPermissionIfNeeded();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                    return;
                }
            } catch (Exception ignored) {}
        }
        Toast.makeText(this, "通知与后台保活权限已就绪或无需额外申请", Toast.LENGTH_SHORT).show();
    }

    private void openUrl(String url) {
        setupPanel.setVisibility(View.GONE);
        setupScroll.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        urlInput.clearFocus();
        webView.loadUrl(url);
    }

    private void showSetup() {
        webView.setVisibility(View.GONE);
        setupScroll.setVisibility(View.VISIBLE);
        setupPanel.setVisibility(View.VISIBLE);
        showMode(!prefs.getBoolean("last_remote", false));
        updateLocalStatusText();
    }

    @Override
    public boolean onCreateOptionsMenu(Menu menu) {
        menu.add(0, 1, 0, "切换模式 / 服务器");
        menu.add(0, 2, 1, "刷新");
        menu.add(0, 3, 2, "重启本地服务");
        menu.add(0, 4, 3, "停止本地服务");
        menu.add(0, 5, 4, "查看本地运行日志");
        return true;
    }

    @Override
    public boolean onOptionsItemSelected(MenuItem item) {
        int id = item.getItemId();
        if (id == 1) { showSetup(); return true; }
        if (id == 2 && webView.getVisibility() == View.VISIBLE) { webView.reload(); return true; }
        if (id == 3) {
            Toast.makeText(this, "正在重启本地运行时…", Toast.LENGTH_SHORT).show();
            LocalRuntimeService.startService(this, readPort(), lanSwitch.isChecked(), true);
            pendingEnterLocal = true;
            handler.postDelayed(pollRunnable, 2000);
            return true;
        }
        if (id == 4) {
            pendingEnterLocal = false;
            handler.removeCallbacks(pollRunnable);
            LocalRuntimeService.stopService(this);
            localStatus.setText("本地服务已停止");
            Toast.makeText(this, "本地服务已停止", Toast.LENGTH_SHORT).show();
            return true;
        }
        if (id == 5) {
            String tail = LocalRuntimeService.readLogTail(this, 120);
            TextView tv = new TextView(this);
            tv.setText(tail);
            tv.setTextSize(11f);
            tv.setPadding(28, 24, 28, 24);
            tv.setTextIsSelectable(true);
            ScrollView sv = new ScrollView(this);
            sv.addView(tv);
            new AlertDialog.Builder(this).setTitle("本地运行时日志").setView(sv).setPositiveButton("关闭", null).show();
            return true;
        }
        return super.onOptionsItemSelected(item);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null && intent.getBooleanExtra("openSetup", false)) showSetup();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (fileCallback != null) {
                fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
                fileCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        LocalRuntimeService.setStatusListener(null);
        if (webView != null) webView.destroy();
        super.onDestroy();
    }
}
