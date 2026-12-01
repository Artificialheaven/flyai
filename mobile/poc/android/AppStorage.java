package top.eastcloud.flyai.poc;

import android.content.Context;
import android.os.StatFs;
import android.system.Os;
import android.system.OsConstants;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;

/**
 * 原生侧存储清理：只暴露 WebView 缓存、更新下载包、运行日志和本地模型目录。
 *
 * rootfs、数据目录与用户导出的图片/下载不在清理范围；所有路径都由本类
 * 固定构造，网页只能按类别 id 删除。
 */
final class AppStorage {
    private AppStorage() {
    }

    private static final String ID_WEBVIEW = "webview_cache";
    private static final String ID_UPDATE = "update_downloads";
    private static final String ID_LOGS = "runtime_logs";
    private static final String ID_LLM = "local_llm";

    static JSONObject scan(Context context) {
        JSONObject out = new JSONObject();
        JSONArray list = new JSONArray();
        try {
            File files = context.getFilesDir();
            add(list, ID_WEBVIEW, context.getCacheDir(), "cache", false);
            add(list, ID_UPDATE,
                    new File(files, "update/download"), "cache", false);
            addFile(list, ID_LOGS, new File(files, "server.log"), "cache", false);
            addFile(list, ID_LOGS, new File(files, "boot.log"), "cache", false);
            add(list, ID_LLM, new File(files, "llama"), "data", true);
            out.put("ok", true);
            out.put("categories", list);
            StatFs stat = new StatFs(files.getAbsolutePath());
            out.put("freeBytes", stat.getAvailableBytes());
            out.put("totalBytes", stat.getTotalBytes());
        } catch (Exception e) {
            return error(e.getMessage());
        }
        return out;
    }

    static JSONObject clear(Context context, String id) {
        try {
            if (ID_WEBVIEW.equals(id)) {
                // WebView 的磁盘缓存需要它自己清；目录内容随后兜底删除。
                clearDirectory(context.getCacheDir());
            } else if (ID_UPDATE.equals(id)) {
                clearDirectory(new File(context.getFilesDir(), "update/download"));
            } else if (ID_LOGS.equals(id)) {
                File files = context.getFilesDir();
                truncate(new File(files, "server.log"));
                truncate(new File(files, "boot.log"));
            } else if (ID_LLM.equals(id)) {
                JSONObject state = LocalLlmService.readState(context.getFilesDir());
                if (state.optBoolean("running") || state.optBoolean("busy")) {
                    return error("本地模型正在运行或下载，请先停止");
                }
                deleteRecursive(new File(context.getFilesDir(), "llama"));
            } else {
                return error("unknown");
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            return out;
        } catch (Exception e) {
            return error(e.getMessage());
        }
    }

    private static void add(JSONArray list, String id, File file,
                            String group, boolean warning) {
        long[] stats = stats(file);
        if (stats[1] <= 0) return;
        try {
            JSONObject item = new JSONObject();
            item.put("id", id);
            item.put("group", group);
            item.put("size", stats[0]);
            item.put("files", stats[1]);
            item.put("path", file.getAbsolutePath());
            item.put("warning", warning);
            list.put(item);
        } catch (Exception ignored) {
        }
    }

    /** 同一类别多个日志文件：合并到已有条目，避免前端出现两行。 */
    private static void addFile(JSONArray list, String id, File file,
                                String group, boolean warning) {
        long[] stats = stats(file);
        if (stats[1] <= 0) return;
        try {
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item == null || !id.equals(item.optString("id"))) continue;
                item.put("size", item.optLong("size") + stats[0]);
                item.put("files", item.optLong("files") + stats[1]);
                item.put("path", item.optString("path") + ", " + file.getAbsolutePath());
                return;
            }
            JSONObject item = new JSONObject();
            item.put("id", id);
            item.put("group", group);
            item.put("size", stats[0]);
            item.put("files", stats[1]);
            item.put("path", file.getAbsolutePath());
            item.put("warning", warning);
            list.put(item);
        } catch (Exception ignored) {
        }
    }

    private static long[] stats(File file) {
        long[] out = new long[]{0, 0};
        if (file == null || isSymlink(file) || !file.exists()) return out;
        if (file.isFile()) {
            out[0] = file.length();
            out[1] = 1;
            return out;
        }
        File[] children = file.listFiles();
        if (children == null) return out;
        for (File child : children) {
            long[] part = stats(child);
            out[0] += part[0];
            out[1] += part[1];
        }
        return out;
    }

    private static void clearDirectory(File dir) {
        if (dir == null || isSymlink(dir) || !dir.isDirectory()) return;
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) deleteRecursive(child);
    }

    private static void deleteRecursive(File file) {
        if (file == null || isSymlink(file)) {
            if (file != null) file.delete();
            return;
        }
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) deleteRecursive(child);
        }
        file.delete();
    }

    private static void truncate(File file) {
        if (file == null || isSymlink(file) || !file.isFile()) return;
        try {
            java.io.FileOutputStream out = new java.io.FileOutputStream(file, false);
            out.close();
        } catch (Exception ignored) {
        }
    }

    private static boolean isSymlink(File file) {
        try {
            int mode = Os.lstat(file.getAbsolutePath()).st_mode;
            return (mode & OsConstants.S_IFMT) == OsConstants.S_IFLNK;
        } catch (Exception e) {
            return false;
        }
    }

    private static JSONObject error(String message) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", false);
            out.put("error", message == null ? "unknown" : message);
        } catch (Exception ignored) {
        }
        return out;
    }
}
