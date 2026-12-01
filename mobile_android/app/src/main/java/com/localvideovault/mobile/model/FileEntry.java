package com.localvideovault.mobile.model;

import org.json.JSONObject;

import java.util.Locale;

public class FileEntry {
    public enum Type {
        FOLDER,
        VIDEO,
        FILE
    }

    public final Type type;
    public final SharedFolder folder;
    public final VideoFile video;
    public final String fileId;
    public final String fileName;
    public final String extension;
    public final long sizeBytes;
    public final String modifiedAt;
    public final boolean image;
    public final String fileNameLower;

    private FileEntry(Type type, SharedFolder folder, VideoFile video, JSONObject file) {
        this.type = type;
        this.folder = folder;
        this.video = video;
        fileId = file == null ? "" : file.optString("id");
        String name = file == null ? "" : file.optString("name");
        String ext = file == null ? "" : stripLeadingDots(file.optString("extension").trim());
        int dot = name.lastIndexOf('.');
        extension = (ext.isEmpty() && dot > 0 ? name.substring(dot + 1) : ext).toLowerCase(Locale.ROOT);
        String nameLower = name.toLowerCase(Locale.ROOT);
        if (extension.isEmpty() || nameLower.endsWith("." + extension)) {
            fileName = name;
            fileNameLower = nameLower;
        } else {
            fileName = name + "." + extension;
            fileNameLower = nameLower + "." + extension;
        }
        sizeBytes = file == null ? 0 : file.optLong("sizeBytes");
        modifiedAt = file == null ? "" : file.optString("modifiedAt");
        image = file != null && (file.optString("mimeType").startsWith("image/")
            || isImageExtension(extension));
    }

    private static String stripLeadingDots(String value) {
        int start = 0;
        int len = value.length();
        while (start < len && value.charAt(start) == '.') {
            start++;
        }
        return start == 0 ? value : value.substring(start);
    }

    private static boolean isImageExtension(String ext) {
        switch (ext) {
            case "avif":
            case "bmp":
            case "gif":
            case "jpg":
            case "jpeg":
            case "png":
            case "svg":
            case "webp":
                return true;
            default:
                return false;
        }
    }

    public static FileEntry folder(SharedFolder folder) {
        return new FileEntry(Type.FOLDER, folder, null, null);
    }

    public static FileEntry video(VideoFile video) {
        return new FileEntry(Type.VIDEO, null, video, null);
    }

    public static FileEntry file(JSONObject file) {
        return new FileEntry(Type.FILE, null, null, file);
    }
}
