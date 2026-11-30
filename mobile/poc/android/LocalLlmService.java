package top.eastcloud.flyai.poc;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 本地大模型 sidecar：按需下载 llama.cpp（骁龙包）与 GGUF 模型，原生启动
 * llama-server（默认 127.0.0.1:8080），供 rootfs 里的 FlyAI 走 OpenAI 兼容接口。
 *
 * 为什么必须放在 Android 层：llama.cpp 的 Android 构建是 bionic 二进制，
 * 依赖 /system/bin/linker64 与 /vendor 下的 DSP/OpenCL 库，无法在 PRoot 的
 * glibc rootfs 里直接执行。服务只做进程与文件，不参与聊天业务。
 */
public class LocalLlmService extends Service {
    private static final String TAG = "FlyAI-LocalLlm";

    public static final String ACTION_DOWNLOAD_ENGINE =
            "top.eastcloud.flyai.poc.LLM_DOWNLOAD_ENGINE";
    public static final String ACTION_DOWNLOAD_MODEL =
            "top.eastcloud.flyai.poc.LLM_DOWNLOAD_MODEL";
    public static final String ACTION_START = "top.eastcloud.flyai.poc.LLM_START";
    public static final String ACTION_STOP = "top.eastcloud.flyai.poc.LLM_STOP";
    public static final String ACTION_CANCEL = "top.eastcloud.flyai.poc.LLM_CANCEL";
    public static final String ACTION_DELETE_MODEL =
            "top.eastcloud.flyai.poc.LLM_DELETE_MODEL";

    static final String EXTRA_MODEL_ID = "model_id";
    static final String EXTRA_CONFIG = "config";

    /** 下载源：auto=源站失败再镜像；origin=只用源站；mirror=只用镜像站。 */
    public static final String PREF_SOURCE = "local_llm_source";
    public static final String SOURCE_AUTO = "auto";
    public static final String SOURCE_ORIGIN = "origin";
    public static final String SOURCE_MIRROR = "mirror";

    private static final String CHANNEL = "flyai_local_llm";
    private static final int NOTIFICATION_ID = 3001;
    private static final int PORT = 8080;
    private static final String ENDPOINT = "http://127.0.0.1:8080/v1";

    /** 固定在 b12859：每日 nightly，v73 的 Hexagon 行为可能回归，不做自动跟随。 */
    private static final String ENGINE_VERSION = "b12859";
    private static final String ENGINE_ARCHIVE_DIR = "llama-b12859";
    private static final long ENGINE_SIZE = 71133379L;
    private static final String ENGINE_SHA256 =
            "b824f914becb9c4bb51cde89e285aa6ea95f5080670874f25200fc2a201d931e";
    private static final String[] ENGINE_URLS = {
            "https://github.com/ggml-org/llama.cpp/releases/download/b12859/"
                    + "llama-b12859-bin-android-arm64-snapdragon.tar.gz",
            "https://ghproxy.net/https://github.com/ggml-org/llama.cpp/releases/download/"
                    + "b12859/llama-b12859-bin-android-arm64-snapdragon.tar.gz",
    };

    private static final Model[] MODELS = {
            new Model(
                    "qwen3.5-0.8b-q4km",
                    "Qwen3.5-0.8B",
                    532517120L,
                    "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
                    new String[]{
                            "https://modelscope.cn/models/unsloth/Qwen3.5-0.8B-GGUF/"
                                    + "resolve/master/Qwen3.5-0.8B-Q4_K_M.gguf",
                            "https://hf-mirror.com/unsloth/Qwen3.5-0.8B-GGUF/"
                                    + "resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf",
                    },
                    6),
            new Model(
                    "qwen3.5-2b-q4km",
                    "Qwen3.5-2B",
                    1280835840L,
                    "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
                    new String[]{
                            "https://modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/"
                                    + "resolve/master/Qwen3.5-2B-Q4_K_M.gguf",
                            "https://hf-mirror.com/unsloth/Qwen3.5-2B-GGUF/"
                                    + "resolve/main/Qwen3.5-2B-Q4_K_M.gguf",
                    },
                    8),
    };

    /** SM8635/8s Gen 3、SM7675、SM7750、SM8735 等 Hexagon v73 需要关 HMX。 */
    private static final List<String> V73_SOCS = Arrays.asList(
            "SM8550", "SM8635", "SM7675", "SM7750", "SM8735",
            "SM7550", "SM7635", "SM6450", "SM6475");

    private static volatile LocalLlmService instance;

    private final Object lock = new Object();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile boolean busy;
    private volatile boolean cancelRequested;
    private volatile String downloadKind = "";
    private volatile long downloadBytes;
    private volatile long downloadTotal;
    private volatile Process server;
    private volatile String runningModelId = "";
    private volatile String runningDevice = "";
    private volatile int runningCtx;
    private volatile String runningKv = "";
    private volatile String lastError = "";
    private long lastNotifyAt;

    private File llamaDir;
    private File engineDir;
    private File modelsDir;
    private File stateFile;
    private File logFile;

    private static final class Model {
        final String id;
        final String name;
        final long size;
        final String sha256;
        final String[] urls;
        final int minRamGb;

        Model(String id, String name, long size, String sha256, String[] urls, int minRamGb) {
            this.id = id;
            this.name = name;
            this.size = size;
            this.sha256 = sha256;
            this.urls = urls;
            this.minRamGb = minRamGb;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        llamaDir = new File(getFilesDir(), "llama");
        engineDir = new File(llamaDir, "engine");
        modelsDir = new File(llamaDir, "models");
        stateFile = new File(llamaDir, "state.json");
        logFile = new File(llamaDir, "server.log");
        if (!modelsDir.isDirectory()) modelsDir.mkdirs();
        createChannel();
        startForegroundCompat("本地模型服务");
        writeState();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || intent.getAction() == null) {
            return START_NOT_STICKY;
        }
        final String action = intent.getAction();
        final String modelId = intent.getStringExtra(EXTRA_MODEL_ID);
        final String config = intent.getStringExtra(EXTRA_CONFIG);

        if (ACTION_CANCEL.equals(action)) {
            cancelRequested = true;
            return START_NOT_STICKY;
        }
        worker.submit(() -> {
            try {
                if (ACTION_DOWNLOAD_ENGINE.equals(action)) {
                    downloadEngine();
                } else if (ACTION_DOWNLOAD_MODEL.equals(action)) {
                    downloadModel(modelId);
                } else if (ACTION_START.equals(action)) {
                    startFromJson(config);
                } else if (ACTION_STOP.equals(action)) {
                    stopServer();
                } else if (ACTION_DELETE_MODEL.equals(action)) {
                    deleteModel(modelId);
                }
            } catch (Throwable error) {
                Log.e(TAG, "action failed: " + action, error);
                lastError = message(error);
                writeState();
            } finally {
                busy = false;
                maybeStopSelf();
            }
        });
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        stopServer();
        instance = null;
        worker.shutdownNow();
        super.onDestroy();
    }

    // ---- 下载 ----

    private void downloadEngine() throws Exception {
        if (busy) {
            lastError = "正在执行其他操作";
            writeState();
            return;
        }
        if (server != null && server.isAlive()) {
            lastError = "请先停止本地模型再下载";
            writeState();
            return;
        }
        File root = resolveEngineRoot();
        File marker = new File(root, "bin/llama-server");
        if (marker.isFile()) {
            lastError = "";
            writeState();
            return;
        }
        busy = true;
        cancelRequested = false;
        downloadKind = "engine";
        downloadBytes = 0;
        downloadTotal = ENGINE_SIZE;
        lastError = "";
        writeState();
        File archive = new File(llamaDir, "engine.tar.gz");
        try {
            ensureSpace(ENGINE_SIZE);
            notifyText("正在下载 llama.cpp 引擎");
            downloadToFile(urlsFor(ENGINE_URLS), archive, ENGINE_SIZE, ENGINE_SHA256, "llama.cpp 引擎");
            notifyText("正在解压引擎");
            deleteRecursive(engineDir);
            engineDir.mkdirs();
            TarGzExtractor.extract(archive, engineDir);
            if (!new File(resolveEngineRoot(), "bin/llama-server").isFile()) {
                throw new IOException("解压后缺少 bin/llama-server");
            }
            //noinspection ResultOfMethodCallIgnored
            archive.delete();
            notifyText("llama.cpp 引擎已就绪");
        } finally {
            downloadKind = "";
            busy = false;
            writeState();
        }
    }

    private void downloadModel(String modelId) throws Exception {
        Model model = findModel(modelId);
        if (model == null) {
            lastError = "未知模型";
            writeState();
            return;
        }
        if (busy) {
            lastError = "正在执行其他操作";
            writeState();
            return;
        }
        if (server != null && server.isAlive()) {
            lastError = "请先停止本地模型再下载";
            writeState();
            return;
        }
        File dest = modelFile(model);
        if (dest.isFile() && dest.length() == model.size) {
            lastError = "";
            writeState();
            return;
        }
        busy = true;
        cancelRequested = false;
        downloadKind = model.id;
        downloadBytes = 0;
        downloadTotal = model.size;
        lastError = "";
        writeState();
        try {
            ensureSpace(model.size);
            notifyText("正在下载 " + model.name);
            downloadToFile(urlsFor(model.urls), dest, model.size, model.sha256, model.name);
            notifyText(model.name + " 下载完成");
        } finally {
            downloadKind = "";
            busy = false;
            writeState();
        }
    }

    private String downloadSource() {
        String value = getSharedPreferences(BootService.PREFS_NAME, MODE_PRIVATE)
                .getString(PREF_SOURCE, SOURCE_AUTO);
        if (!SOURCE_ORIGIN.equals(value) && !SOURCE_MIRROR.equals(value)) {
            return SOURCE_AUTO;
        }
        return value;
    }

    /** 按设置裁剪候选 URL：auto 依次尝试，origin/mirror 只保留对应那一项。 */
    private String[] urlsFor(String[] urls) {
        String source = downloadSource();
        if (SOURCE_ORIGIN.equals(source) && urls.length > 0) {
            return new String[]{urls[0]};
        }
        if (SOURCE_MIRROR.equals(source) && urls.length > 1) {
            return new String[]{urls[1]};
        }
        return urls;
    }

    private void ensureSpace(long need) throws IOException {
        long free = llamaDir.getUsableSpace();
        long margin = 512L * 1024 * 1024;
        if (free < need + margin) {
            throw new IOException("存储空间不足：需要约 " + mb(need + margin)
                    + "MB，剩余 " + mb(free) + "MB");
        }
    }

    private void downloadToFile(String[] urls, File dest, long expectedSize,
                                String expectedSha, String label) throws Exception {
        File part = new File(dest.getPath() + ".part");
        long offset = part.isFile() ? part.length() : 0L;
        if (offset > expectedSize) {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            offset = 0L;
        }
        if (offset == expectedSize && part.length() == expectedSize) {
            finalizeDownload(part, dest, expectedSha, label);
            return;
        }
        Exception last = null;
        for (String url : urls) {
            if (cancelRequested) break;
            HttpURLConnection conn = null;
            try {
                conn = open(url, offset);
                int code = conn.getResponseCode();
                if (code == 416 && part.length() == expectedSize) {
                    finalizeDownload(part, dest, expectedSha, label);
                    return;
                }
                if (code != 200 && code != 206) {
                    throw new IOException("HTTP " + code);
                }
                long appendFrom = offset;
                if (code == 200) {
                    appendFrom = 0L;
                }
                long contentLength = conn.getContentLengthLong();
                downloadBytes = appendFrom;
                downloadTotal = contentLength > 0 ? appendFrom + contentLength : expectedSize;
                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(part, appendFrom > 0)) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    long lastWrite = 0L;
                    while ((read = in.read(buffer)) > 0) {
                        if (cancelRequested) {
                            throw new IOException("已取消");
                        }
                        out.write(buffer, 0, read);
                        downloadBytes += read;
                        long now = System.currentTimeMillis();
                        if (now - lastWrite > 800L) {
                            lastWrite = now;
                            writeState();
                            notifyProgress(label);
                        }
                    }
                }
                if (part.length() != expectedSize) {
                    throw new IOException("下载不完整：" + part.length() + "/" + expectedSize);
                }
                finalizeDownload(part, dest, expectedSha, label);
                return;
            } catch (Exception error) {
                last = error;
                if (cancelRequested) break;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        if (cancelRequested) {
            throw new IOException("已取消");
        }
        throw last == null ? new IOException("下载失败") : last;
    }

    private void finalizeDownload(File part, File dest, String expectedSha, String label)
            throws Exception {
        if (expectedSha != null && !expectedSha.isEmpty()) {
            notifyText("正在校验 " + label);
            String actual = sha256(part);
            if (!expectedSha.equalsIgnoreCase(actual)) {
                //noinspection ResultOfMethodCallIgnored
                part.delete();
                throw new IOException("SHA-256 校验失败");
            }
        }
        deleteIfExists(dest);
        if (!part.renameTo(dest)) {
            copyFile(part, dest);
            deleteIfExists(part);
        }
    }

    private static HttpURLConnection open(String url, long offset) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(30000);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", "FlyAI-POC/1.9");
        if (offset > 0) {
            conn.setRequestProperty("Range", "bytes=" + offset + "-");
        }
        return conn;
    }

    // ---- 启动/停止 ----

    private void startFromJson(String configJson) throws Exception {
        JSONObject cfg = configJson == null || configJson.isEmpty()
                ? new JSONObject() : new JSONObject(configJson);
        String modelId = cfg.optString("modelId", MODELS[0].id);
        Model model = findModel(modelId);
        if (model == null) throw new IOException("未知模型");
        File modelPath = modelFile(model);
        File engineRoot = resolveEngineRoot();
        File binary = new File(engineRoot, "bin/llama-server");
        if (!binary.isFile()) throw new IOException("请先下载 llama.cpp 引擎");
        if (!modelPath.isFile() || modelPath.length() != model.size) {
            throw new IOException("请先下载 " + model.name);
        }
        if (busy) throw new IOException("正在下载，请稍后再启动");
        if (server != null && server.isAlive()) stopServer();
        if (healthOk()) throw new IOException("端口 " + PORT + " 已被占用");

        String mode = cfg.optString("device", "auto");
        String device = chooseDevice(mode);
        int ctx = cfg.optInt("ctx", 32768);
        int threads = cfg.optInt("threads", Math.min(4,
                Runtime.getRuntime().availableProcessors()));
        if (threads < 1) threads = 1;
        String kv = cfg.optString("kvType", "q8_0");

        List<String> cmd = new ArrayList<>();
        cmd.add(binary.getAbsolutePath());
        cmd.add("-m");
        cmd.add(modelPath.getAbsolutePath());
        cmd.add("--host");
        cmd.add("127.0.0.1");
        cmd.add("--port");
        cmd.add(String.valueOf(PORT));
        cmd.add("-c");
        cmd.add(String.valueOf(ctx));
        cmd.add("--parallel");
        cmd.add("1");
        cmd.add("-t");
        cmd.add(String.valueOf(threads));
        cmd.add("--jinja");
        cmd.add("-ctk");
        cmd.add(kv);
        cmd.add("-ctv");
        cmd.add(kv);
        cmd.add("-cram");
        cmd.add("512");
        cmd.add("-dev");
        cmd.add(device);
        if (!"none".equals(device)) {
            cmd.add("-ngl");
            cmd.add("99");
        }

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(engineRoot);
        pb.redirectErrorStream(true);
        // 每次启动截断日志，失败时只回看本次
        pb.redirectOutput(ProcessBuilder.Redirect.to(logFile));
        File libDir = new File(engineRoot, "lib");
        // libggml-opencl.so / libggml-hexagon.so 直接依赖 /vendor/lib64 下的
        // libOpenCL.so、libcdsprpc.so；App 默认命名空间不会自动搜索 vendor，
        // 必须显式加进 LD_LIBRARY_PATH（否则 exec 阶段就 CANNOT LINK）。
        String libraryPath = libDir.getAbsolutePath()
                + ":/vendor/lib64:/vendor/lib64/hw:/odm/lib64";
        pb.environment().put("LD_LIBRARY_PATH", libraryPath);
        pb.environment().put("ADSP_LIBRARY_PATH",
                libDir.getAbsolutePath() + ":/vendor/lib64");
        pb.environment().put("GGML_HEXAGON_HOSTBUF", "0");
        if (isV73()) {
            pb.environment().put("GGML_HEXAGON_NHMX", "0");
        }

        lastError = "";
        notifyText("正在启动 " + model.name);
        Process process = pb.start();
        server = process;
        runningModelId = model.id;
        runningDevice = device;
        runningCtx = ctx;
        runningKv = kv;
        writeState();
        watch(process);

        if (!waitHealth(process, 120000L)) {
            String tail = tail(logFile, 2000);
            stopServer();
            throw new IOException("启动失败" + (tail.isEmpty() ? "" : "：" + tail));
        }
        notifyText(model.name + " 已在本机运行");
        writeState();
    }

    private void watch(final Process process) {
        new Thread(() -> {
            int code = -1;
            try {
                code = process.waitFor();
            } catch (InterruptedException ignored) {
            }
            synchronized (lock) {
                if (server == process) {
                    server = null;
                    runningModelId = "";
                    runningDevice = "";
                    runningCtx = 0;
                    runningKv = "";
                    lastError = "本地模型进程已退出（" + code + "）";
                    writeState();
                    notifyText("本地模型已停止");
                    maybeStopSelf();
                }
            }
        }, "flyai-llm-watch").start();
    }

    private boolean waitHealth(Process process, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (healthOk()) return true;
            if (!process.isAlive()) return false;
            try {
                Thread.sleep(500L);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
        return false;
    }

    private static boolean healthOk() {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL("http://127.0.0.1:" + PORT + "/health")
                    .openConnection();
            conn.setConnectTimeout(800);
            conn.setReadTimeout(800);
            return conn.getResponseCode() == 200;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void stopServer() {
        Process process = server;
        server = null;
        if (process != null) {
            process.destroy();
            try {
                Thread.sleep(2500L);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            if (process.isAlive()) process.destroyForcibly();
        }
        runningModelId = "";
        runningDevice = "";
        runningCtx = 0;
        runningKv = "";
        writeState();
    }

    private void deleteModel(String modelId) throws Exception {
        Model model = findModel(modelId);
        if (model == null) return;
        if (model.id.equals(runningModelId)) {
            stopServer();
        }
        deleteIfExists(modelFile(model));
        deleteIfExists(new File(modelFile(model).getPath() + ".part"));
        writeState();
    }

    // ---- 状态 ----

    private JSONObject buildState() {
        JSONObject out = new JSONObject();
        try {
            File root = resolveEngineRoot();
            boolean engineInstalled = new File(root, "bin/llama-server").isFile();
            JSONObject engine = new JSONObject();
            engine.put("version", ENGINE_VERSION);
            engine.put("size", ENGINE_SIZE);
            engine.put("installed", engineInstalled);
            engine.put("downloading", "engine".equals(downloadKind));
            engine.put("progress", progress());
            out.put("engine", engine);

            JSONArray models = new JSONArray();
            for (Model model : MODELS) {
                File file = modelFile(model);
                JSONObject item = new JSONObject();
                item.put("id", model.id);
                item.put("name", model.name);
                item.put("size", model.size);
                item.put("minRamGb", model.minRamGb);
                item.put("installed", file.isFile() && file.length() == model.size);
                item.put("downloading", model.id.equals(downloadKind));
                item.put("progress", model.id.equals(downloadKind) ? progress() : 0);
                models.put(item);
            }
            out.put("models", models);

            boolean alive = server != null && server.isAlive();
            out.put("running", alive);
            out.put("modelId", alive ? runningModelId : "");
            out.put("device", alive ? runningDevice : "");
            out.put("ctx", alive ? runningCtx : 0);
            out.put("kvType", alive ? runningKv : "");
            out.put("endpoint", ENDPOINT);
            out.put("soc", socModel());
            out.put("qualcomm", isQualcomm());
            out.put("v73", isV73());
            out.put("source", downloadSource());
            out.put("busy", busy);
            out.put("error", lastError == null ? "" : lastError);
            out.put("freeBytes", llamaDir.getUsableSpace());
            out.put("logTail", tail(logFile, 1200));
        } catch (Exception error) {
            Log.w(TAG, "buildState failed", error);
        }
        return out;
    }

    private int progress() {
        if (downloadTotal <= 0) return 0;
        long percent = downloadBytes * 100L / downloadTotal;
        if (percent < 0) percent = 0;
        if (percent > 100) percent = 100;
        return (int) percent;
    }

    private synchronized void writeState() {
        if (llamaDir == null) return;
        try {
            if (!llamaDir.isDirectory()) llamaDir.mkdirs();
            File tmp = new File(stateFile.getPath() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(buildState().toString().getBytes("UTF-8"));
            }
            if (!tmp.renameTo(stateFile)) {
                copyFile(tmp, stateFile);
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Exception error) {
            Log.w(TAG, "writeState failed", error);
        }
    }

    static JSONObject readState(File filesDir) {
        LocalLlmService service = instance;
        if (service != null) {
            return service.buildState();
        }
        File file = new File(new File(filesDir, "llama"), "state.json");
        if (file.isFile()) {
            try {
                JSONObject out = new JSONObject(readText(file));
                out.put("running", false);
                out.put("busy", false);
                JSONObject engine = out.optJSONObject("engine");
                if (engine != null) {
                    engine.put("downloading", false);
                    engine.put("progress", 0);
                }
                JSONArray models = out.optJSONArray("models");
                if (models != null) {
                    for (int i = 0; i < models.length(); i++) {
                        JSONObject item = models.optJSONObject(i);
                        if (item != null) {
                            item.put("downloading", false);
                            item.put("progress", 0);
                        }
                    }
                }
                return out;
            } catch (Exception ignored) {
            }
        }
        return defaultState(filesDir);
    }

    static JSONObject catalogJson() {
        JSONObject out = new JSONObject();
        try {
            JSONObject engine = new JSONObject();
            engine.put("version", ENGINE_VERSION);
            engine.put("size", ENGINE_SIZE);
            out.put("engine", engine);
            JSONArray models = new JSONArray();
            for (Model model : MODELS) {
                JSONObject item = new JSONObject();
                item.put("id", model.id);
                item.put("name", model.name);
                item.put("size", model.size);
                item.put("minRamGb", model.minRamGb);
                models.put(item);
            }
            out.put("models", models);
            out.put("soc", socModel());
            out.put("qualcomm", isQualcomm());
            out.put("v73", isV73());
            out.put("port", PORT);
        } catch (Exception ignored) {
        }
        return out;
    }

    private static JSONObject defaultState(File filesDir) {
        JSONObject out = new JSONObject();
        try {
            File llama = new File(filesDir, "llama");
            File engine = new File(llama, "engine");
            boolean installed = new File(resolveEngineRoot(engine), "bin/llama-server").isFile();
            JSONObject engineObj = new JSONObject();
            engineObj.put("version", ENGINE_VERSION);
            engineObj.put("size", ENGINE_SIZE);
            engineObj.put("installed", installed);
            engineObj.put("downloading", false);
            engineObj.put("progress", 0);
            out.put("engine", engineObj);
            JSONArray models = new JSONArray();
            for (Model model : MODELS) {
                JSONObject item = new JSONObject();
                item.put("id", model.id);
                item.put("name", model.name);
                item.put("size", model.size);
                item.put("minRamGb", model.minRamGb);
                File file = new File(new File(llama, "models"), model.id + ".gguf");
                item.put("installed", file.isFile() && file.length() == model.size);
                item.put("downloading", false);
                item.put("progress", 0);
                models.put(item);
            }
            out.put("models", models);
            out.put("running", false);
            out.put("busy", false);
            out.put("endpoint", ENDPOINT);
            out.put("soc", socModel());
            out.put("qualcomm", isQualcomm());
            out.put("v73", isV73());
            out.put("error", "");
            out.put("freeBytes", llama.getUsableSpace());
        } catch (Exception ignored) {
        }
        return out;
    }

    private void maybeStopSelf() {
        if (server == null && !busy) {
            stopForeground(true);
            stopSelf();
        }
    }

    // ---- 工具 ----

    private File resolveEngineRoot() {
        return resolveEngineRoot(engineDir);
    }

    private static File resolveEngineRoot(File base) {
        if (new File(base, "bin/llama-server").isFile()) return base;
        File direct = new File(base, ENGINE_ARCHIVE_DIR);
        if (new File(direct, "bin/llama-server").isFile()) return direct;
        File[] children = base.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory() && new File(child, "bin/llama-server").isFile()) {
                    return child;
                }
            }
        }
        return new File(base, ENGINE_ARCHIVE_DIR);
    }

    private File modelFile(Model model) {
        return new File(modelsDir, model.id + ".gguf");
    }

    private static Model findModel(String id) {
        for (Model model : MODELS) {
            if (model.id.equals(id)) return model;
        }
        return null;
    }

    private static String chooseDevice(String mode) {
        if ("cpu".equals(mode)) return "none";
        if ("npu".equals(mode)) return "HTP0";
        if ("opencl".equals(mode)) return "GPUOpenCL";
        return isQualcomm() ? "HTP0" : "none";
    }

    private static volatile String cachedSoc;
    private static volatile String cachedBoard;
    private static volatile Boolean cachedQualcomm;
    private static volatile Boolean cachedV73;

    private static String socModel() {
        String cached = cachedSoc;
        if (cached != null) return cached;
        String soc = "";
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                String value = Build.SOC_MODEL;
                if (value != null && !value.trim().isEmpty()) soc = value.trim();
            }
        } catch (Throwable ignored) {
        }
        if (soc.isEmpty()) soc = getProp("ro.soc.model");
        if (soc.isEmpty()) soc = boardPlatform();
        cachedSoc = soc;
        return soc;
    }

    private static String boardPlatform() {
        String cached = cachedBoard;
        if (cached != null) return cached;
        String board = getProp("ro.board.platform");
        cachedBoard = board;
        return board;
    }

    private static String getProp(String key) {
        Process process = null;
        try {
            process = new ProcessBuilder("getprop", key).redirectErrorStream(true).start();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), "UTF-8"))) {
                String line = reader.readLine();
                process.waitFor();
                return line == null ? "" : line.trim();
            }
        } catch (Exception ignored) {
            return "";
        } finally {
            if (process != null) process.destroy();
        }
    }

    private static boolean isQualcomm() {
        Boolean cached = cachedQualcomm;
        if (cached != null) return cached;
        String soc = socModel().toUpperCase();
        String board = boardPlatform().toLowerCase();
        boolean value = soc.startsWith("SM") || soc.contains("QCOM")
                || board.contains("pineapple") || board.contains("crow")
                || board.contains("parrot") || board.contains("taro")
                || board.contains("kalama");
        cachedQualcomm = value;
        return value;
    }

    private static boolean isV73() {
        Boolean cached = cachedV73;
        if (cached != null) return cached;
        String soc = socModel().toUpperCase();
        boolean value = false;
        for (String item : V73_SOCS) {
            if (item.equals(soc)) {
                value = true;
                break;
            }
        }
        cachedV73 = value;
        return value;
    }

    private static String tail(File file, int maxBytes) {
        if (file == null || !file.isFile()) return "";
        try (FileInputStream in = new FileInputStream(file)) {
            long length = file.length();
            long start = Math.max(0, length - maxBytes);
            in.skip(start);
            byte[] data = new byte[(int) (length - start)];
            int offset = 0;
            while (offset < data.length) {
                int read = in.read(data, offset, data.length - offset);
                if (read <= 0) break;
                offset += read;
            }
            return new String(data, 0, offset, "UTF-8");
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String readText(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] data = new byte[(int) file.length()];
            int offset = 0;
            while (offset < data.length) {
                int read = in.read(data, offset, data.length - offset);
                if (read <= 0) break;
                offset += read;
            }
            return new String(data, 0, offset, "UTF-8");
        }
    }

    private static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[1 << 16];
            int read;
            while ((read = in.read(buffer)) > 0) {
                digest.update(buffer, 0, read);
            }
        }
        StringBuilder builder = new StringBuilder();
        for (byte value : digest.digest()) {
            builder.append(String.format("%02x", value & 0xff));
        }
        return builder.toString();
    }

    private static void copyFile(File source, File target) throws IOException {
        try (InputStream in = new FileInputStream(source);
             OutputStream out = new FileOutputStream(target)) {
            byte[] buffer = new byte[1 << 16];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
            }
        }
    }

    private static void deleteIfExists(File file) {
        if (file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private static void deleteRecursive(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursive(child);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    private static String mb(long bytes) {
        return String.valueOf(bytes / (1024L * 1024L));
    }

    private static String message(Throwable error) {
        String text = error.getMessage();
        return text == null || text.isEmpty() ? error.getClass().getSimpleName() : text;
    }

    // ---- 通知 ----

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(
                CHANNEL, "本地模型", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("在本机下载和运行小型语言模型");
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pending = PendingIntent.getActivity(this, 0, open, flags);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        return builder
                .setContentTitle("FlyAI 本地模型")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setOngoing(true)
                .setContentIntent(pending)
                .build();
    }

    private void startForegroundCompat(String text) {
        Notification notification = buildNotification(text);
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void notifyText(String text) {
        try {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.notify(NOTIFICATION_ID, buildNotification(text));
        } catch (Exception ignored) {
        }
    }

    private void notifyProgress(String label) {
        long now = System.currentTimeMillis();
        if (now - lastNotifyAt < 1000L) return;
        lastNotifyAt = now;
        notifyText(label + " " + progress() + "%");
    }
}
