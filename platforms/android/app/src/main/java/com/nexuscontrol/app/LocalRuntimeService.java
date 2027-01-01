package com.nexuscontrol.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 内置本地运行时前台服务：在手机上直接运行服务端（Node.js 内置运行时 + 纯 JS 载荷）。
 * 运行二进制来自 nativeLibraryDir（Android 10+ 允许 exec 的目录），数据保存在应用私有目录。
 */
public class LocalRuntimeService extends Service {
    public static final String ACTION_START = "com.nexuscontrol.app.runtime.START";
    public static final String ACTION_STOP = "com.nexuscontrol.app.runtime.STOP";
    public static final String EXTRA_PORT = "port";
    public static final String EXTRA_LAN = "lan";
    public static final String EXTRA_RESTART = "restart";

    private static final String CHANNEL_ID = "nexus_runtime";
    private static final int NOTIF_ID = 1003;

    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);
    private static final AtomicBoolean STARTING = new AtomicBoolean(false);
    private static volatile String lastStatus = "内置运行时未启动";
    private static volatile Process currentProcess;
    private static volatile boolean userRequestedStop = false;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private Thread workerThread;
    private File logFile;

    public static boolean isRunning() {
        return RUNNING.get() || STARTING.get();
    }

    public static String getLastStatus() {
        return lastStatus;
    }

    public static void startService(Context ctx, int port, boolean lan, boolean restart) {
        Intent i = new Intent(ctx, LocalRuntimeService.class);
        i.setAction(ACTION_START);
        i.putExtra(EXTRA_PORT, port);
        i.putExtra(EXTRA_LAN, lan);
        i.putExtra(EXTRA_RESTART, restart);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.startForegroundService(i);
        } else {
            ctx.startService(i);
        }
    }

    public static void stopService(Context ctx) {
        Intent i = new Intent(ctx, LocalRuntimeService.class);
        i.setAction(ACTION_STOP);
        ctx.startService(i);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        logFile = new File(getFilesDir(), "runtime/runtime.log");
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            userRequestedStop = true;
            stopRuntime();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        int port = intent != null ? intent.getIntExtra(EXTRA_PORT, 8080) : 8080;
        boolean lan = intent != null && intent.getBooleanExtra(EXTRA_LAN, false);
        boolean restart = intent != null && intent.getBooleanExtra(EXTRA_RESTART, false);
        port = Math.max(1024, Math.min(65535, port));

        startForegroundCompat(port, "正在启动本地运行时…");
        acquireLocks();

        if (RUNNING.get() && !restart && currentProcess != null && currentProcess.isAlive()) {
            lastStatus = "本地服务端已在运行：" + localUrl(port, lan);
            updateNotification(lastStatus);
            notifyListener();
            return START_STICKY;
        }

        if (STARTING.get() && !restart) {
            return START_STICKY;
        }

        if (restart) {
            userRequestedStop = true;
            stopProcessOnly();
            userRequestedStop = false;
        }

        userRequestedStop = false;
        STARTING.set(true);
        final int fPort = port;
        final boolean fLan = lan;
        workerThread = new Thread(() -> runNodeLoop(fPort, fLan), "nexus-node-launcher");
        workerThread.start();
        return START_STICKY;
    }

    private String localUrl(int port, boolean lan) {
        return "http://" + (lan ? "0.0.0.0" : "127.0.0.1") + ":" + port;
    }

    private void runNodeLoop(int port, boolean lan) {
        int attempts = 0;
        while (!userRequestedStop && attempts < 3) {
            attempts++;
            try {
                File serverDir = ensureServerPayloadExtracted();
                File dataDir = new File(getFilesDir(), "runtime/data");
                File tmpDir = new File(getFilesDir(), "runtime/tmp");
                File homeDir = new File(getFilesDir(), "runtime/home");
                dataDir.mkdirs();
                tmpDir.mkdirs();
                homeDir.mkdirs();

                String nativeLibDir = getApplicationInfo().nativeLibraryDir;
                File nodeBin = new File(nativeLibDir, "libnexusnode.so");
                if (!nodeBin.exists()) {
                    throw new IOException("内置 Node 二进制不存在：" + nodeBin.getAbsolutePath());
                }
                nodeBin.setExecutable(true, false);

                String bind = lan ? "0.0.0.0" : "127.0.0.1";
                List<String> cmd = new ArrayList<>();
                cmd.add(nodeBin.getAbsolutePath());
                cmd.add(new File(serverDir, "dist/server/main.js").getAbsolutePath());
                cmd.add("server");
                cmd.add("--foreground");
                cmd.add("--bind");
                cmd.add(bind);
                cmd.add("--port");
                cmd.add(String.valueOf(port));

                ProcessBuilder pb = new ProcessBuilder(cmd);
                pb.directory(serverDir);
                pb.redirectErrorStream(true);
                logFile.getParentFile().mkdirs();
                pb.redirectOutput(ProcessBuilder.Redirect.appendTo(logFile));

                java.util.Map<String, String> env = pb.environment();
                env.put("LD_LIBRARY_PATH", nativeLibDir);
                env.put("HOME", homeDir.getAbsolutePath());
                env.put("TMPDIR", tmpDir.getAbsolutePath());
                env.put("PATH", nativeLibDir + ":/system/bin:/system/xbin");
                env.put("NODE_ENV", "production");
                env.put("NEXUS_SQLITE_DRIVER", "node:sqlite");
                File caCert = new File(serverDir, "ca-certificates.crt");
                if (caCert.exists()) env.put("SSL_CERT_FILE", caCert.getAbsolutePath());
                env.put("NEXUS_DATA_DIR", dataDir.getAbsolutePath());
                env.put("NEXUS_PORT", String.valueOf(port));
                env.put("NEXUS_BIND", bind);

                lastStatus = "正在启动内置 Node 运行时（第 " + attempts + " 次）…";
                notifyListener();
                appendLog("[service] 启动命令：" + String.join(" ", cmd) + "\n");

                Process p = pb.start();
                currentProcess = p;
                STARTING.set(false);
                RUNNING.set(true);
                lastStatus = "本地服务端运行中：" + localUrl(port, lan);
                updateNotification(lastStatus);
                notifyListener();

                int exitCode = p.waitFor();
                RUNNING.set(false);
                currentProcess = null;
                appendLog("\n[service] Node 进程退出，exitCode=" + exitCode + "\n");
                if (userRequestedStop) break;
                if (attempts < 3) {
                    Thread.sleep(1500L * attempts);
                } else {
                    lastStatus = "本地服务异常退出（code=" + exitCode + "），请在菜单「运行日志」查看原因";
                }
            } catch (Exception e) {
                STARTING.set(false);
                RUNNING.set(false);
                appendLog("[service] 启动异常：" + e + "\n");
                lastStatus = "本地运行时启动失败：" + e.getMessage();
            }
        }
        STARTING.set(false);
        notifyListener();
    }

    /** 把 APK assets/server 释放到应用私有目录，带版本戳避免每次启动重复拷贝。 */
    private synchronized File ensureServerPayloadExtracted() throws IOException {
        File outDir = new File(getFilesDir(), "runtime/server");
        String apkVersion = readVersionStamp();
        File stampFile = new File(outDir, ".asset-stamp");
        String existingStamp = "";
        if (stampFile.exists()) {
            try (BufferedReader br = new BufferedReader(new FileReader(stampFile))) {
                existingStamp = String.valueOf(br.readLine());
            } catch (Exception ignored) {}
        }
        File entryJs = new File(outDir, "dist/server/main.js");
        if (!existingStamp.equals(apkVersion) || !entryJs.exists()) {
            deleteRecursively(outDir);
            outDir.mkdirs();
            copyAssetDir("server", outDir);
            try (FileOutputStream fos = new FileOutputStream(stampFile)) {
                fos.write((apkVersion + "\n").getBytes("UTF-8"));
            }
            appendLog("[service] 已释放服务端载荷到 " + outDir.getAbsolutePath() + "\n");
        }
        return outDir;
    }

    private String readVersionStamp() {
        try (InputStream in = getAssets().open("server/package.json")) {
            byte[] b = new byte[4096];
            int n = in.read(b);
            String s = n > 0 ? new String(b, 0, n, "UTF-8") : "";
            int i = s.indexOf("\"version\"");
            return i >= 0 ? s.substring(i, Math.min(s.length(), i + 40)) : String.valueOf(System.currentTimeMillis());
        } catch (Exception e) {
            return "v0";
        }
    }

    private void copyAssetDir(String assetPath, File destDir) throws IOException {
        String[] children = getAssets().list(assetPath);
        if (children == null) return;
        if (children.length == 0) {
            // 叶子文件（或空目录）：尝试按文件拷贝
            File outFile = destDir;
            copyAssetFile(assetPath, outFile);
            return;
        }
        destDir.mkdirs();
        for (String child : children) {
            copyAssetDir(assetPath + "/" + child, new File(destDir, child));
        }
    }

    private void copyAssetFile(String assetPath, File outFile) throws IOException {
        outFile.getParentFile().mkdirs();
        try (InputStream in = getAssets().open(assetPath);
             OutputStream out = new FileOutputStream(outFile)) {
            byte[] buf = new byte[65536];
            int r;
            while ((r = in.read(buf)) != -1) {
                out.write(buf, 0, r);
            }
        } catch (IOException e) {
            // 空目录在 AssetManager.list 中表现为无子项且无文件流，忽略空目录失败
            if (!outFile.exists()) {
                try { outFile.createNewFile(); } catch (IOException ignored) {}
            }
        }
    }

    private static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        File[] list = f.listFiles();
        if (list != null) {
            for (File child : list) deleteRecursively(child);
        }
        f.delete();
    }

    private void acquireLocks() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && (wakeLock == null || !wakeLock.isHeld())) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nexuscontrol:runtime");
                wakeLock.acquire();
            }
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && (wifiLock == null || !wifiLock.isHeld())) {
                wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "nexuscontrol:wifi");
                wifiLock.acquire();
            }
        } catch (Exception e) {
            appendLog("[service] WakeLock/WifiLock 获取失败：" + e + "\n");
        }
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (Exception ignored) {}
        wakeLock = null;
        wifiLock = null;
    }

    private void stopRuntime() {
        RUNNING.set(false);
        STARTING.set(false);
        lastStatus = "本地服务已停止";
        stopProcessOnly();
        releaseLocks();
        notifyListener();
    }

    private void stopProcessOnly() {
        Process p = currentProcess;
        if (p != null) {
            try {
                p.destroy();
                Thread.sleep(1200);
                if (p.isAlive()) p.destroyForcibly();
            } catch (Exception ignored) {}
        }
        currentProcess = null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID, getString(R.string.runtime_channel_name), NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("NexusControl 内置本地服务端后台运行通知");
                nm.createNotificationChannel(ch);
            }
        }
    }

    private void startForegroundCompat(int port, String text) {
        updateNotification(text);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIF_ID, buildNotification(text), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIF_ID, buildNotification(text));
            }
        } catch (Exception e) {
            appendLog("[service] startForeground 警告：" + e + "\n");
        }
    }

    private void updateNotification(String text) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
        } catch (Exception ignored) {}
    }

    private Notification buildNotification(String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 1, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stopIntent = new Intent(this, LocalRuntimeService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 2, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        b.setContentTitle("NexusControl 本地运行时")
                .setContentText(text)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentIntent(pi)
                .setOngoing(true)
                .addAction(0, "停止服务", stopPi);
        return b.build();
    }

    public interface StatusListener {
        void onStatusChanged(String status);
    }

    private static StatusListener listener;
    public static void setStatusListener(StatusListener l) {
        listener = l;
    }

    private static void notifyListener() {
        StatusListener l = listener;
        if (l != null) l.onStatusChanged(lastStatus);
    }

    public File getLogFile() {
        return logFile;
    }

    public static String readLogTail(Context ctx, int maxLines) {
        File f = new File(ctx.getFilesDir(), "runtime/runtime.log");
        if (!f.exists()) return "暂无运行日志（本地服务尚未启动过）。";
        List<String> lines = new ArrayList<>();
        try (BufferedReader br = new BufferedReader(new FileReader(f))) {
            String line;
            while ((line = br.readLine()) != null) {
                lines.add(line);
                if (lines.size() > maxLines) lines.remove(0);
            }
        } catch (Exception e) {
            return "读取日志失败：" + e.getMessage();
        }
        StringBuilder sb = new StringBuilder();
        for (String l : lines) sb.append(l).append('\n');
        return sb.length() == 0 ? "日志为空" : sb.toString();
    }

    private void appendLog(String line) {
        try {
            if (logFile == null) return;
            logFile.getParentFile().mkdirs();
            FileOutputStream fos = new FileOutputStream(logFile, true);
            fos.write(line.getBytes("UTF-8"));
            fos.close();
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        userRequestedStop = true;
        stopProcessOnly();
        RUNNING.set(false);
        STARTING.set(false);
        releaseLocks();
        super.onDestroy();
    }
}
