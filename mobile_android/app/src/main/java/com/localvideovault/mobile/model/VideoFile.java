package com.localvideovault.mobile.model;

public class VideoFile {
    public final String id;
    public final String title;
    public final String folderId;
    public final String folderName;
    public final String parentDirectoryId;
    public final String size;
    public final long sizeBytes;
    public final String duration;
    public final String modifiedAt;
    public final String codec;
    public final String resolution;
    public final String posterUrl;
    public final String streamUrl;
    public final String path;
    public final String extension;
    public final String searchText;
    public final String fileSearchText;
    private final boolean hlsStream;

    public VideoFile(
        String id,
        String title,
        String folderId,
        String folderName,
        String parentDirectoryId,
        String size,
        long sizeBytes,
        String duration,
        String modifiedAt,
        String codec,
        String resolution,
        String posterUrl,
        String streamUrl,
        String path,
        String extension
    ) {
        this.id = id;
        this.title = title;
        this.folderId = folderId;
        this.folderName = folderName;
        this.parentDirectoryId = parentDirectoryId;
        this.size = size;
        this.sizeBytes = sizeBytes;
        this.duration = duration;
        this.modifiedAt = modifiedAt;
        this.codec = codec;
        this.resolution = resolution;
        this.posterUrl = posterUrl;
        this.streamUrl = streamUrl;
        this.path = path;
        String cleanExt = extension == null ? "" : extension.trim();
        if (cleanExt.startsWith(".")) {
            cleanExt = cleanExt.substring(1);
        }
        this.extension = cleanExt;
        this.hlsStream = !this.extension.isEmpty()
            ? "mkv".equalsIgnoreCase(this.extension)
            : (path != null && path.toLowerCase(java.util.Locale.ROOT).endsWith(".mkv"));
        String baseSearch = ((title == null ? "" : title) + " "
            + (folderName == null ? "" : folderName) + " "
            + (codec == null ? "" : codec) + " "
            + (resolution == null ? "" : resolution)).toLowerCase(java.util.Locale.ROOT);
        this.searchText = baseSearch;
        this.fileSearchText = path == null || path.isEmpty()
            ? baseSearch
            : (baseSearch + " " + path.toLowerCase(java.util.Locale.ROOT));
    }

    public boolean usesHls() {
        return hlsStream;
    }

    public boolean matchesQuery(String normalizedQuery) {
        return normalizedQuery == null || normalizedQuery.isEmpty() || searchText.contains(normalizedQuery);
    }

    public boolean matchesFileQuery(String normalizedQuery) {
        return normalizedQuery == null || normalizedQuery.isEmpty() || fileSearchText.contains(normalizedQuery);
    }
}
