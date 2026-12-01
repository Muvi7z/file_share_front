package com.localvideovault.mobile.data;

import com.localvideovault.mobile.model.FileEntry;
import com.localvideovault.mobile.model.SharedFolder;
import com.localvideovault.mobile.model.VideoFile;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

public class VaultRepository {
    private final List<SharedFolder> folders = new ArrayList<>();
    private final List<VideoFile> videos = new ArrayList<>();
    private final Map<String, SharedFolder> folderById = new HashMap<>();
    private final Map<String, VideoFile> videoById = new HashMap<>();
    private List<SharedFolder> cachedEnabledFolders = null;
    private Set<String> cachedEnabledRootIds = null;

    public VaultRepository() {
    }

    public List<SharedFolder> getFolders() {
        return new ArrayList<>(folders);
    }

    public void replaceData(List<SharedFolder> nextFolders, List<VideoFile> nextVideos) {
        folders.clear();
        folderById.clear();
        for (SharedFolder folder : nextFolders) {
            folders.add(folder);
            if (folder.id != null) {
                folderById.put(folder.id, folder);
            }
        }
        videos.clear();
        videoById.clear();
        for (VideoFile video : nextVideos) {
            videos.add(video);
            if (video.id != null) {
                videoById.put(video.id, video);
            }
        }
        invalidateFolderCaches();
    }

    public void mergeFileEntries(List<FileEntry> entries) {
        for (FileEntry entry : entries) {
            if (entry.type == FileEntry.Type.FOLDER && entry.folder != null) {
                upsertFolder(entry.folder);
            } else if (entry.type == FileEntry.Type.VIDEO && entry.video != null) {
                upsertVideo(entry.video);
            }
        }
    }

    public boolean removeVideoById(String videoId) {
        if (videoId == null || videoId.isEmpty()) return false;
        boolean removed = videoById.remove(videoId) != null;
        for (int index = videos.size() - 1; index >= 0; index--) {
            if (videoId.equals(videos.get(index).id)) {
                videos.remove(index);
                removed = true;
            }
        }
        return removed;
    }

    public boolean removeFolderById(String folderId) {
        if (folderId == null || folderId.isEmpty()) return false;
        Set<String> removedIds = new HashSet<>();
        removedIds.add(folderId);
        boolean grew = true;
        while (grew) {
            grew = false;
            for (SharedFolder folder : folders) {
                if (folder.parentId != null && removedIds.contains(folder.parentId) && removedIds.add(folder.id)) {
                    grew = true;
                }
            }
        }
        boolean removed = false;
        for (int index = folders.size() - 1; index >= 0; index--) {
            String id = folders.get(index).id;
            if (removedIds.contains(id)) {
                folders.remove(index);
                folderById.remove(id);
                removed = true;
            }
        }
        for (int index = videos.size() - 1; index >= 0; index--) {
            VideoFile video = videos.get(index);
            if (removedIds.contains(video.folderId) || removedIds.contains(video.parentDirectoryId)) {
                videos.remove(index);
                videoById.remove(video.id);
                removed = true;
            }
        }
        if (removed) {
            invalidateFolderCaches();
        }
        return removed;
    }

    public List<SharedFolder> getEnabledFolders() {
        if (cachedEnabledFolders != null) {
            return cachedEnabledFolders;
        }
        List<SharedFolder> result = new ArrayList<>();
        for (SharedFolder folder : folders) {
            if (folder.isRoot && folder.enabled) {
                result.add(folder);
            }
        }
        cachedEnabledFolders = Collections.unmodifiableList(result);
        return cachedEnabledFolders;
    }

    public int getTotalEnabledVideoCount() {
        Set<String> enabledRootIds = enabledRootIds();
        if (enabledRootIds.isEmpty()) {
            return 0;
        }
        int count = 0;
        for (int i = 0, n = videos.size(); i < n; i++) {
            if (enabledRootIds.contains(videos.get(i).folderId)) {
                count++;
            }
        }
        return count;
    }

    public List<VideoFile> getVideos(String folderId, String query) {
        String normalized = query == null ? "" : query.trim().toLowerCase(Locale.ROOT);
        boolean matchAllFolders = "all".equals(folderId);
        Set<String> enabledRootIds = enabledRootIds();
        if (enabledRootIds.isEmpty()) {
            return Collections.emptyList();
        }

        List<VideoFile> result = new ArrayList<>();
        for (int i = 0, n = videos.size(); i < n; i++) {
            VideoFile video = videos.get(i);
            if (!enabledRootIds.contains(video.folderId)) {
                continue;
            }
            if (!matchAllFolders && !video.folderId.equals(folderId)) {
                continue;
            }
            if (video.matchesQuery(normalized)) {
                result.add(video);
            }
        }
        return result;
    }

    public List<FileEntry> getDirectoryEntries(String folderId, String query) {
        String normalized = query == null ? "" : query.trim().toLowerCase(Locale.ROOT);
        Set<String> enabledRootIds = enabledRootIds();

        List<FileEntry> result = new ArrayList<>();
        for (SharedFolder folder : folders) {
            boolean isRoot = folderId == null && folder.parentId == null;
            boolean isChild = folderId != null && folderId.equals(folder.parentId);
            boolean matchesQuery = normalized.isEmpty() || folder.nameLower.contains(normalized);
            if (enabledRootIds.contains(folder.rootFolderId) && (isRoot || isChild) && matchesQuery) {
                result.add(FileEntry.folder(folder));
            }
        }

        if (folderId != null) {
            for (VideoFile video : videos) {
                if (folderId.equals(video.parentDirectoryId) && video.matchesQuery(normalized)) {
                    result.add(FileEntry.video(video));
                }
            }
        }

        return result;
    }

    public SharedFolder getDirectory(String folderId) {
        if (folderId == null || folderId.isEmpty()) {
            return null;
        }
        return folderById.get(folderId);
    }

    public VideoFile findVideoById(String videoId) {
        if (videoId == null || videoId.isEmpty()) {
            return null;
        }
        return videoById.get(videoId);
    }

    public List<SharedFolder> getBreadcrumbs(String folderId) {
        List<SharedFolder> result = new ArrayList<>();
        SharedFolder cursor = getDirectory(folderId);
        int guard = 0;
        while (cursor != null && guard++ < 64) {
            result.add(0, cursor);
            cursor = getDirectory(cursor.parentId);
        }
        return result;
    }

    private Set<String> enabledRootIds() {
        if (cachedEnabledRootIds != null) {
            return cachedEnabledRootIds;
        }
        Set<String> result = new HashSet<>();
        for (SharedFolder folder : getEnabledFolders()) {
            result.add(folder.id);
        }
        cachedEnabledRootIds = result;
        return result;
    }

    private void invalidateFolderCaches() {
        cachedEnabledFolders = null;
        cachedEnabledRootIds = null;
    }

    private void upsertFolder(SharedFolder folder) {
        if (folder.id != null && folderById.containsKey(folder.id)) {
            for (int index = 0, n = folders.size(); index < n; index++) {
                if (folders.get(index).id.equals(folder.id)) {
                    folders.set(index, folder);
                    break;
                }
            }
        } else {
            folders.add(folder);
        }
        if (folder.id != null) {
            folderById.put(folder.id, folder);
        }
        invalidateFolderCaches();
    }

    private void upsertVideo(VideoFile video) {
        if (video.id != null && videoById.containsKey(video.id)) {
            for (int index = 0, n = videos.size(); index < n; index++) {
                if (videos.get(index).id.equals(video.id)) {
                    videos.set(index, video);
                    break;
                }
            }
        } else {
            videos.add(video);
        }
        if (video.id != null) {
            videoById.put(video.id, video);
        }
    }

}
