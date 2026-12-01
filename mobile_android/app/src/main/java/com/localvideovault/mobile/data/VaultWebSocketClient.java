package com.localvideovault.mobile.data;

import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Persistent WebSocket client for Local Video Vault:
 * registers this device (TV or mobile), receives online TV lists,
 * live library updates, and remote playback commands (tv.open).
 */
public class VaultWebSocketClient {
    public static final class TvDevice {
        public final String id;
        public final String name;
        public final String type;

        public TvDevice(String id, String name, String type) {
            this.id = id;
            this.name = name;
            this.type = type;
        }
    }

    public static final class RemoteEntry {
        public final String id;
        public final String type;

        public RemoteEntry(String id, String type) {
            this.id = id;
            this.type = type;
        }
    }

    public static final class RemoteOpenCommand {
        public final String deviceId;
        public final String mode;
        public final List<RemoteEntry> entries;
        public final String senderName;
        public final String senderDeviceId;

        public RemoteOpenCommand(
            String deviceId,
            String mode,
            List<RemoteEntry> entries,
            String senderName,
            String senderDeviceId
        ) {
            this.deviceId = deviceId;
            this.mode = mode;
            this.entries = entries;
            this.senderName = senderName;
            this.senderDeviceId = senderDeviceId;
        }
    }

    public interface Listener {
        void onConnectionChanged(boolean connected);
        void onTvDevices(List<TvDevice> devices);
        void onRemoteOpen(RemoteOpenCommand command);
        void onLibraryEntry(JSONObject entryPayload);
        void onLibraryEntryDelete(JSONObject entryPayload);
        void onLibraryRefresh();
    }

    private final ApiClient apiClient;
    private final OkHttpClient wsHttpClient;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private final String deviceId;
    private final String deviceType;
    private volatile String deviceName;
    private volatile boolean running = false;
    private volatile boolean connected = false;
    private volatile boolean useFallback = false;
    private int attempt = 0;
    private WebSocket activeSocket = null;

    private final Runnable reconnectTask = this::openSocket;

    public VaultWebSocketClient(
        ApiClient apiClient,
        String deviceId,
        String deviceName,
        String deviceType,
        Listener listener
    ) {
        this.apiClient = apiClient;
        this.wsHttpClient = apiClient.webSocketClient();
        this.deviceId = deviceId;
        this.deviceName = deviceName;
        this.deviceType = deviceType;
        this.listener = listener;
    }

    public void start() {
        if (running) return;
        running = true;
        attempt = 0;
        openSocket();
    }

    public void reconnect(String nextDeviceName) {
        if (nextDeviceName != null && !nextDeviceName.trim().isEmpty()) {
            this.deviceName = nextDeviceName.trim();
        }
        mainHandler.removeCallbacks(reconnectTask);
        WebSocket old = activeSocket;
        activeSocket = null;
        if (old != null) {
            old.close(1000, "reconnect");
        }
        if (running) {
            attempt = 0;
            openSocket();
        }
    }

    public void reconnectIfDisconnected() {
        if (!running) return;
        synchronized (this) {
            if (activeSocket != null && connected) {
                return;
            }
        }
        mainHandler.removeCallbacks(reconnectTask);
        attempt = 0;
        openSocket();
    }

    public void stop() {
        running = false;
        mainHandler.removeCallbacks(reconnectTask);
        WebSocket old = activeSocket;
        activeSocket = null;
        if (old != null) {
            old.close(1000, "shutdown");
        }
        notifyConnection(false);
    }

    public boolean isConnected() {
        return connected;
    }

    public String getDeviceId() {
        return deviceId;
    }

    public String getDeviceName() {
        return deviceName;
    }

    private synchronized void openSocket() {
        if (!running || activeSocket != null) {
            return;
        }
        String url = apiClient.webSocketUrl(deviceId, deviceName, deviceType, useFallback);
        Request request;
        try {
            request = new Request.Builder().url(url).build();
        } catch (Exception ignored) {
            scheduleReconnect();
            return;
        }

        final WebSocket[] holder = new WebSocket[1];
        holder[0] = wsHttpClient.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(WebSocket webSocket, Response response) {
                if (!running || activeSocket != webSocket) {
                    webSocket.close(1000, "stale");
                    return;
                }
                attempt = 0;
                notifyConnection(true);
            }

            @Override
            public void onMessage(WebSocket webSocket, String text) {
                if (!running || activeSocket != webSocket || text == null || text.isEmpty()) {
                    return;
                }
                handleIncomingMessage(text);
            }

            @Override
            public void onClosing(WebSocket webSocket, int code, String reason) {
                webSocket.close(1000, null);
            }

            @Override
            public void onClosed(WebSocket webSocket, int code, String reason) {
                handleSocketEnded(webSocket, false);
            }

            @Override
            public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                handleSocketEnded(webSocket, true);
            }
        });
        activeSocket = holder[0];
    }

    private synchronized void handleSocketEnded(WebSocket socket, boolean failure) {
        if (activeSocket != socket) {
            return;
        }
        activeSocket = null;
        notifyConnection(false);
        if (!running) {
            return;
        }
        if (failure && apiClient.hasFallbackEndpoint()) {
            useFallback = !useFallback;
        }
        scheduleReconnect();
    }

    private void scheduleReconnect() {
        if (!running) return;
        mainHandler.removeCallbacks(reconnectTask);
        long delayMs = Math.min(1500L * (1L << Math.min(attempt, 3)), 12_000L);
        attempt++;
        mainHandler.postDelayed(reconnectTask, delayMs);
    }

    private void notifyConnection(boolean isNowConnected) {
        if (connected == isNowConnected) return;
        connected = isNowConnected;
        mainHandler.post(() -> listener.onConnectionChanged(isNowConnected));
    }

    private void handleIncomingMessage(String raw) {
        try {
            JSONObject message = new JSONObject(raw);
            String type = message.optString("type", "");
            if (type.isEmpty()) {
                return;
            }

            Object payloadObj = message.opt("payload");
            if ("library.update".equals(type) || "library.updated".equals(type)) {
                if (payloadObj instanceof JSONObject) {
                    JSONObject payload = (JSONObject) payloadObj;
                    String action = payload.optString("type", "").trim().toLowerCase();
                    JSONObject nestedFile = payload.optJSONObject("file");
                    if (("add".equals(action) || "delete".equals(action))
                        && nestedFile != null
                        && isFileBrowserEntryPayload(nestedFile)) {
                        if ("delete".equals(action)) {
                            mainHandler.post(() -> listener.onLibraryEntryDelete(nestedFile));
                        } else {
                            mainHandler.post(() -> listener.onLibraryEntry(nestedFile));
                        }
                        return;
                    }
                    if (isFileBrowserEntryPayload(payload)) {
                        mainHandler.post(() -> listener.onLibraryEntry(payload));
                        return;
                    }
                }
                mainHandler.post(listener::onLibraryRefresh);
                return;
            }

            if (payloadObj instanceof JSONObject) {
                JSONObject payload = (JSONObject) payloadObj;
                if (isFileBrowserEntryPayload(payload)) {
                    mainHandler.post(() -> listener.onLibraryEntry(payload));
                    return;
                }
            }

            if ("tv.devices".equals(type) && payloadObj instanceof JSONArray) {
                JSONArray array = (JSONArray) payloadObj;
                List<TvDevice> devices = new ArrayList<>();
                for (int i = 0; i < array.length(); i++) {
                    JSONObject item = array.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("id", "").trim();
                    if (id.isEmpty()) continue;
                    String name = item.optString("name", "Телевизор").trim();
                    String devType = item.optString("type", "tv").trim();
                    devices.add(new TvDevice(id, name.isEmpty() ? "Телевизор" : name, devType));
                }
                mainHandler.post(() -> listener.onTvDevices(devices));
                return;
            }

            if ("tv.open".equals(type) && payloadObj instanceof JSONObject) {
                JSONObject payload = (JSONObject) payloadObj;
                String targetDeviceId = payload.optString("deviceId", "");
                String mode = payload.optString("mode", "replace").trim();
                if (mode.isEmpty()) mode = "replace";

                List<RemoteEntry> entries = new ArrayList<>();
                JSONArray rawEntries = payload.optJSONArray("entries");
                if (rawEntries != null) {
                    for (int i = 0; i < rawEntries.length(); i++) {
                        JSONObject item = rawEntries.optJSONObject(i);
                        if (item == null) continue;
                        String id = item.optString("id", "").trim();
                        if (id.isEmpty()) continue;
                        String entryType = item.optString("type", "video").trim();
                        entries.add(new RemoteEntry(id, entryType.isEmpty() ? "video" : entryType));
                    }
                }

                String senderName = extractSenderName(message, payload, deviceName);
                String senderDeviceId = extractSenderId(message, payload);
                RemoteOpenCommand cmd = new RemoteOpenCommand(
                    targetDeviceId,
                    mode,
                    entries,
                    senderName,
                    senderDeviceId
                );
                mainHandler.post(() -> listener.onRemoteOpen(cmd));
            }
        } catch (Exception ignored) {
            // Ignore malformed WebSocket payloads.
        }
    }

    private boolean isFileBrowserEntryPayload(JSONObject payload) {
        String entryType = payload.optString("type", "");
        return ("video".equals(entryType) && payload.optJSONObject("video") != null)
            || ("file".equals(entryType) && payload.optJSONObject("file") != null)
            || ("folder".equals(entryType) && payload.optJSONObject("folder") != null);
    }

    private String extractSenderName(JSONObject envelope, JSONObject payload, String ownName) {
        String[] keys = {
            "senderName",
            "senderDeviceName",
            "fromDeviceName",
            "sourceDeviceName",
            "clientName",
            "fromName",
            "originName",
            "initiatorName"
        };
        for (String key : keys) {
            String value = firstNonEmpty(payload.optString(key, ""), envelope.optString(key, ""));
            if (!value.isEmpty()) return value;
        }
        String[] nestedKeys = {"sender", "fromDevice", "sourceDevice", "from", "source", "client"};
        for (String key : nestedKeys) {
            String fromPayload = extractNameFromObjectOrString(payload.opt(key));
            if (!fromPayload.isEmpty()) return fromPayload;
            String fromEnvelope = extractNameFromObjectOrString(envelope.opt(key));
            if (!fromEnvelope.isEmpty()) return fromEnvelope;
        }
        // Sometimes backend puts sender name into deviceName at envelope root
        String envDeviceName = envelope.optString("deviceName", "").trim();
        if (!envDeviceName.isEmpty() && !envDeviceName.equals(ownName)) {
            return envDeviceName;
        }
        String senderType = firstNonEmpty(
            payload.optString("senderType", ""),
            payload.optString("fromDeviceType", ""),
            envelope.optString("senderType", ""),
            envelope.optString("fromDeviceType", "")
        ).toLowerCase();
        if ("mobile".equals(senderType)) return "Смартфон";
        if ("web".equals(senderType)) return "Браузер ПК";
        if ("tv".equals(senderType)) return "Телевизор";
        return "";
    }

    private String extractSenderId(JSONObject envelope, JSONObject payload) {
        String[] keys = {"senderDeviceId", "fromDeviceId", "sourceDeviceId", "senderId", "clientId"};
        for (String key : keys) {
            String value = firstNonEmpty(payload.optString(key, ""), envelope.optString(key, ""));
            if (!value.isEmpty()) return value;
        }
        String[] nestedKeys = {"sender", "fromDevice", "sourceDevice", "from", "client"};
        for (String key : nestedKeys) {
            JSONObject obj = payload.optJSONObject(key);
            if (obj == null) obj = envelope.optJSONObject(key);
            if (obj != null) {
                String id = obj.optString("id", "").trim();
                if (!id.isEmpty()) return id;
            }
        }
        return "";
    }

    private String extractNameFromObjectOrString(Object raw) {
        if (raw instanceof String) {
            return ((String) raw).trim();
        }
        if (raw instanceof JSONObject) {
            JSONObject obj = (JSONObject) raw;
            return firstNonEmpty(
                obj.optString("name", ""),
                obj.optString("deviceName", ""),
                obj.optString("title", "")
            );
        }
        return "";
    }

    private String firstNonEmpty(String... candidates) {
        for (String c : candidates) {
            if (c != null) {
                String trimmed = c.trim();
                if (!trimmed.isEmpty() && !"null".equalsIgnoreCase(trimmed)) {
                    return trimmed;
                }
            }
        }
        return "";
    }
}
