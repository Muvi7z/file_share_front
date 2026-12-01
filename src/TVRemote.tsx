import "./tv-remote.css";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  FileAudio,
  FileVideo,
  GripVertical,
  ListPlus,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  Tv,
  Unplug,
  X
} from "lucide-react";
import { getVideo, getVideoPosterUrl, getWebSocketUrl, normalizeFileBrowserEntry, openOnTV, reportPlayNowOnTV } from "./api";
import type { CmdOpenOnTV, FileBrowserEntry, LibraryUpdateCommandType, SharedFile, TVDevice, TVEntry, TVEntryType, TVNowPlaying, TVOpenMode, TVPlayNowStatus, TVQueueItem, VideoFile } from "./types";

const deviceIdStorageKey = "local-video-vault-device-id";
const connectedTvStorageKey = "local-video-vault-connected-tv";
const queueStorageKey = "local-video-vault-tv-queue";
const activeQueueItemStorageKey = "local-video-vault-tv-active-item";

function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(deviceIdStorageKey);
    if (existing) return existing;
    const created = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `web-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    localStorage.setItem(deviceIdStorageKey, created);
    return created;
  } catch {
    return `web-${Date.now()}`;
  }
}

function detectClientDevice(): { deviceType: "web" | "mobile" | "tv"; deviceName: string } {
  const params = new URLSearchParams(window.location.search);
  if (params.get("deviceType") === "tv" || params.get("tv") === "1") {
    return {
      deviceType: "tv",
      deviceName: params.get("deviceName") || "Телевизор"
    };
  }
  const ua = navigator.userAgent || "";
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    || window.matchMedia("(max-width: 760px)").matches;
  if (isMobile) {
    if (/iPhone/i.test(ua)) return { deviceType: "mobile", deviceName: "iPhone" };
    if (/iPad/i.test(ua)) return { deviceType: "mobile", deviceName: "iPad" };
    if (/Android/i.test(ua)) return { deviceType: "mobile", deviceName: "Смартфон Android" };
    return { deviceType: "mobile", deviceName: "Смартфон" };
  }
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /YaBrowser/i.test(ua)
      ? "Яндекс Браузер"
      : /OPR\//i.test(ua)
        ? "Opera"
        : /Firefox\//i.test(ua)
          ? "Firefox"
          : /Chrome\//i.test(ua)
            ? "Chrome"
            : /Safari\//i.test(ua)
              ? "Safari"
              : "Браузер ПК";
  const os = /Windows/i.test(ua)
    ? "Windows"
    : /Macintosh|Mac OS/i.test(ua)
      ? "Mac"
      : /Linux/i.test(ua)
        ? "Linux"
        : "";
  return {
    deviceType: "web",
    deviceName: os ? `${browser} · ${os}` : browser
  };
}

function isFileBrowserEntryPayload(payload: unknown): payload is FileBrowserEntry {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const candidate = payload as Record<string, unknown>;
  return (
    (candidate.type === "video" && Boolean(candidate.video)) ||
    (candidate.type === "file" && Boolean(candidate.file)) ||
    (candidate.type === "folder" && Boolean(candidate.folder))
  );
}

function parseLibraryUpdatePayload(
  payload: unknown
): { action: LibraryUpdateCommandType; entry: FileBrowserEntry } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const candidate = payload as Record<string, unknown>;
  const rawAction = typeof candidate.type === "string" ? candidate.type.trim().toLowerCase() : "";
  if ((rawAction === "add" || rawAction === "delete") && isFileBrowserEntryPayload(candidate.file)) {
    return {
      action: rawAction,
      entry: normalizeFileBrowserEntry(candidate.file)
    };
  }
  if (isFileBrowserEntryPayload(payload)) {
    return {
      action: "add",
      entry: normalizeFileBrowserEntry(payload)
    };
  }
  return null;
}

export function isAudioSharedFile(file: Pick<SharedFile, "extension" | "name" | "mimeType">): boolean {
  if (file.mimeType?.toLowerCase().startsWith("audio/")) return true;
  const ext = (file.extension || file.name.split(".").pop() || "").replace(/^\.+/, "").toLowerCase();
  return ["mp3", "aac", "flac", "wav", "ogg", "opus", "m4a"].includes(ext);
}

export function videoToTVQueueItem(video: VideoFile): TVQueueItem {
  return {
    id: video.id,
    type: "video",
    title: video.title,
    subtitle: [video.folderName, video.resolution, video.size].filter(Boolean).join(" · "),
    posterUrl: getVideoPosterUrl(video.id, video.posterRevision)
  };
}

export function audioFileToTVQueueItem(file: SharedFile): TVQueueItem {
  return {
    id: file.id,
    type: "audio",
    title: file.name,
    subtitle: [file.folderName, file.extension?.toUpperCase(), file.size].filter(Boolean).join(" · ")
  };
}

export type LiveToast = {
  id: number;
  text: string;
  tone?: "default" | "success";
};

function loadSavedQueue(): TVQueueItem[] {
  try {
    const raw = sessionStorage.getItem(queueStorageKey);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? (parsed as TVQueueItem[]) : [];
  } catch {
    return [];
  }
}

function isPlayNowMessageType(type: string): boolean {
  const normalized = type.trim().toLowerCase();
  return (
    normalized === "tv.play.now" ||
    normalized === "tv.play_now" ||
    normalized === "tv.playnow" ||
    normalized === "tv.playing" ||
    normalized === "tv.now_playing" ||
    normalized === "tv.nowplaying" ||
    normalized === "tv.state" ||
    normalized === "tv.status" ||
    normalized === "play.now"
  );
}

function normalizeEntryType(raw: unknown): TVEntryType {
  if (raw === "audio" || raw === "file" || raw === "video") return raw;
  return "video";
}

function parseTvNowPlayingPayload(
  rawPayload: unknown,
  fallbackDeviceId = ""
): { deviceId: string; state: TVNowPlaying | null } | null {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return null;
  }
  const p = rawPayload as Record<string, unknown>;
  const deviceObj = p.device && typeof p.device === "object" ? (p.device as Record<string, unknown>) : null;
  const deviceId = String(p.deviceId ?? p.tvId ?? deviceObj?.id ?? fallbackDeviceId ?? "").trim();
  if (!deviceId) return null;

  const entriesArr = Array.isArray(p.entries) ? p.entries : null;
  const firstEntry = entriesArr && entriesArr.length > 0 && typeof entriesArr[0] === "object"
    ? (entriesArr[0] as Record<string, unknown>)
    : null;
  const entryObj = (p.entry && typeof p.entry === "object" ? (p.entry as Record<string, unknown>) : null)
    ?? (p.currentEntry && typeof p.currentEntry === "object" ? (p.currentEntry as Record<string, unknown>) : null)
    ?? (p.video && typeof p.video === "object" ? (p.video as Record<string, unknown>) : null)
    ?? (p.file && typeof p.file === "object" ? (p.file as Record<string, unknown>) : null)
    ?? firstEntry;

  const rawIdCandidate = entryObj?.id ?? p.videoId ?? p.fileId ?? p.entryId ?? p.mediaId
    ?? (p.id && p.id !== deviceId && p.type !== "tv" ? p.id : "");
  const entryId = typeof rawIdCandidate === "string" ? rawIdCandidate.trim() : "";

  const rawStatus = typeof p.status === "string" ? p.status.trim().toLowerCase() : "";
  const isStopped = !entryId
    || rawStatus === "stopped"
    || rawStatus === "idle"
    || rawStatus === "none"
    || p.stopped === true;

  if (isStopped) {
    return { deviceId, state: null };
  }

  const isPaused = rawStatus === "paused"
    || p.paused === true
    || p.playing === false
    || p.isPlaying === false;
  const status: TVPlayNowStatus = isPaused ? "paused" : "playing";

  const entryType = normalizeEntryType(
    entryObj?.type ?? (p.type !== "tv" ? p.type : undefined) ?? (p.fileId ? "audio" : "video")
  );
  const titleCandidate = entryObj?.title ?? entryObj?.name ?? p.title ?? p.videoTitle ?? p.fileName;
  const title = typeof titleCandidate === "string" ? titleCandidate.trim() : undefined;
  const source = p.source === "local" || p.source === "remote" ? p.source : undefined;

  return {
    deviceId,
    state: {
      deviceId,
      entryId,
      type: entryType,
      title: title || undefined,
      isPlaying: !isPaused,
      status,
      source,
      updatedAt: Date.now()
    }
  };
}

export function useVaultWebSocket({
  videos = [],
  onLibraryEntry,
  onLibraryDelete,
  onLibraryRefresh,
  onOpenFromRemote
}: {
  videos?: VideoFile[];
  onLibraryEntry: (entry: FileBrowserEntry) => void;
  onLibraryDelete?: (entry: FileBrowserEntry) => void;
  onLibraryRefresh: () => void;
  onOpenFromRemote?: (cmd: CmdOpenOnTV) => void;
}) {
  const [tvDevices, setTvDevices] = useState<TVDevice[]>([]);
  const [connectedTvId, setConnectedTvId] = useState<string>(() => {
    try { return localStorage.getItem(connectedTvStorageKey) || ""; } catch { return ""; }
  });
  const [tvQueue, setTvQueue] = useState<TVQueueItem[]>(loadSavedQueue);
  const [activeQueueItemId, setActiveQueueItemId] = useState<string | null>(() => {
    try { return sessionStorage.getItem(activeQueueItemStorageKey) || null; } catch { return null; }
  });
  const [tvNowPlayingByDevice, setTvNowPlayingByDevice] = useState<Record<string, TVNowPlaying>>({});
  const [resolvedVideosById, setResolvedVideosById] = useState<Record<string, VideoFile>>({});
  const [isSyncedWithTv, setIsSyncedWithTv] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [toast, setToast] = useState<LiveToast | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const tvDevicesRef = useRef<TVDevice[]>([]);
  const connectedTvIdRef = useRef(connectedTvId);
  tvDevicesRef.current = tvDevices;
  connectedTvIdRef.current = connectedTvId;
  const callbacksRef = useRef({ onLibraryEntry, onLibraryDelete, onLibraryRefresh, onOpenFromRemote });
  callbacksRef.current = { onLibraryEntry, onLibraryDelete, onLibraryRefresh, onOpenFromRemote };

  const showToast = useCallback((text: string, tone: "default" | "success" = "default") => {
    setToast({ id: Date.now(), text, tone });
  }, []);

  useEffect(() => {
    try {
      sessionStorage.setItem(queueStorageKey, JSON.stringify(tvQueue));
    } catch {
      // Ignore storage errors.
    }
  }, [tvQueue]);

  useEffect(() => {
    try {
      if (activeQueueItemId) sessionStorage.setItem(activeQueueItemStorageKey, activeQueueItemId);
      else sessionStorage.removeItem(activeQueueItemStorageKey);
    } catch {
      // Ignore storage errors.
    }
  }, [activeQueueItemId]);

  const connectedTv = useMemo(
    () => tvDevices.find((item) => item.id === connectedTvId) ?? null,
    [tvDevices, connectedTvId]
  );

  const activeTargetTv = useMemo(() => {
    if (connectedTv) return connectedTv;
    if (tvDevices.length === 1) return tvDevices[0];
    let latestDevice: TVDevice | null = null;
    let latestTime = -1;
    for (const device of tvDevices) {
      const playing = tvNowPlayingByDevice[device.id];
      if (playing && playing.updatedAt > latestTime) {
        latestTime = playing.updatedAt;
        latestDevice = device;
      }
    }
    return latestDevice;
  }, [connectedTv, tvDevices, tvNowPlayingByDevice]);

  // If the previously selected TV disappears from the network, reset active sync state & prune stale nowPlaying
  useEffect(() => {
    if (connectedTvId && tvDevices.length > 0 && !tvDevices.some((item) => item.id === connectedTvId)) {
      setIsSyncedWithTv(false);
    }
    const onlineIds = new Set(tvDevices.map((item) => item.id));
    setTvNowPlayingByDevice((current) => {
      const keys = Object.keys(current);
      if (keys.every((id) => onlineIds.has(id))) return current;
      const next: Record<string, TVNowPlaying> = {};
      for (const id of keys) {
        if (onlineIds.has(id)) next[id] = current[id];
      }
      return next;
    });
  }, [connectedTvId, tvDevices]);

  const rawNowPlaying = activeTargetTv ? (tvNowPlayingByDevice[activeTargetTv.id] ?? null) : null;

  // Resolve full metadata for locally playing TV video if not already in the loaded catalog
  useEffect(() => {
    if (!rawNowPlaying || rawNowPlaying.type !== "video" || !rawNowPlaying.entryId) return;
    const id = rawNowPlaying.entryId;
    if (videos.some((v) => v.id === id) || resolvedVideosById[id] || tvQueue.some((q) => q.id === id)) {
      return;
    }
    let cancelled = false;
    void getVideo(id)
      .then((video) => {
        if (!cancelled && video) {
          setResolvedVideosById((prev) => (prev[id] ? prev : { ...prev, [id]: video }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [rawNowPlaying, resolvedVideosById, tvQueue, videos]);

  const tvNowPlaying = useMemo<TVNowPlaying | null>(() => {
    if (!rawNowPlaying) return null;
    const fromCatalog = videos.find((v) => v.id === rawNowPlaying.entryId) ?? resolvedVideosById[rawNowPlaying.entryId];
    const fromQueue = tvQueue.find((q) => q.id === rawNowPlaying.entryId);
    if (fromCatalog) {
      return {
        ...rawNowPlaying,
        title: fromCatalog.title || rawNowPlaying.title,
        subtitle: [fromCatalog.folderName, fromCatalog.resolution, fromCatalog.size].filter(Boolean).join(" · "),
        posterUrl: getVideoPosterUrl(fromCatalog.id, fromCatalog.posterRevision)
      };
    }
    if (fromQueue) {
      return {
        ...rawNowPlaying,
        title: fromQueue.title || rawNowPlaying.title,
        subtitle: fromQueue.subtitle || rawNowPlaying.subtitle,
        posterUrl: fromQueue.posterUrl || rawNowPlaying.posterUrl
      };
    }
    return {
      ...rawNowPlaying,
      title: rawNowPlaying.title || (rawNowPlaying.type === "audio" ? "Аудио на ТВ" : "Видео на ТВ"),
      posterUrl: rawNowPlaying.type === "video" ? getVideoPosterUrl(rawNowPlaying.entryId) : undefined
    };
  }, [rawNowPlaying, resolvedVideosById, tvQueue, videos]);

  // Real active queue item ID: prefer live TV state when available!
  const effectiveActiveQueueItemId = useMemo<string | null>(() => {
    if (tvNowPlaying) {
      return tvQueue.some((item) => item.id === tvNowPlaying.entryId) ? tvNowPlaying.entryId : null;
    }
    return isSyncedWithTv ? activeQueueItemId : null;
  }, [activeQueueItemId, isSyncedWithTv, tvNowPlaying, tvQueue]);

  const hasLiveTvPlayback = Boolean(tvNowPlaying && tvNowPlaying.entryId);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => {
      setToast((current) => (current?.id === toast.id ? null : current));
    }, 3400);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    let disposed = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let hasConnectedOnce = false;
    const deviceId = getOrCreateDeviceId();
    const { deviceType, deviceName } = detectClientDevice();

    const connect = () => {
      if (disposed) return;
      if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
        return;
      }

      let socket: WebSocket;
      try {
        socket = new WebSocket(getWebSocketUrl({ deviceId, deviceName, deviceType }));
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = socket;

      socket.onopen = () => {
        if (disposed || wsRef.current !== socket) {
          socket.close();
          return;
        }
        attempt = 0;
        setWsConnected(true);
        if (hasConnectedOnce) {
          callbacksRef.current.onLibraryRefresh();
        }
        hasConnectedOnce = true;
      };

      socket.onmessage = (event) => {
        if (disposed || wsRef.current !== socket || typeof event.data !== "string") return;
        try {
          const message = JSON.parse(event.data) as { type?: string; payload?: unknown };
          if (!message || typeof message.type !== "string") return;

          if (message.type === "library.update" || message.type === "library.updated") {
            const parsed = parseLibraryUpdatePayload(message.payload);
            if (parsed) {
              if (parsed.action === "delete") {
                const deletedId =
                  parsed.entry.type === "video"
                    ? parsed.entry.video.id
                    : parsed.entry.type === "file"
                      ? parsed.entry.file.id
                      : null;
                if (deletedId) {
                  setTvQueue((current) => current.filter((item) => item.id !== deletedId));
                  setActiveQueueItemId((current) => (current === deletedId ? null : current));
                }
                callbacksRef.current.onLibraryDelete?.(parsed.entry);
                if (parsed.entry.type === "video") {
                  showToast(`Удалено видео: ${parsed.entry.video.title}`, "default");
                } else if (parsed.entry.type === "file") {
                  showToast(`Удалён файл: ${parsed.entry.file.name}`, "default");
                } else if (parsed.entry.type === "folder") {
                  showToast(`Удалена папка: ${parsed.entry.folder.name}`, "default");
                }
              } else {
                callbacksRef.current.onLibraryEntry(parsed.entry);
                if (parsed.entry.type === "video") {
                  showToast(`Добавлено видео: ${parsed.entry.video.title}`, "default");
                } else if (parsed.entry.type === "file") {
                  showToast(`Добавлен файл: ${parsed.entry.file.name}`, "default");
                } else if (parsed.entry.type === "folder") {
                  showToast(`Обновлена папка: ${parsed.entry.folder.name}`, "default");
                }
              }
              return;
            }

            callbacksRef.current.onLibraryRefresh();
            return;
          }

          if (isFileBrowserEntryPayload(message.payload)) {
            const normalized = normalizeFileBrowserEntry(message.payload);
            callbacksRef.current.onLibraryEntry(normalized);
            if (normalized.type === "video") {
              showToast(`Добавлено видео: ${normalized.video.title}`, "default");
            } else if (normalized.type === "file") {
              showToast(`Добавлен файл: ${normalized.file.name}`, "default");
            } else if (normalized.type === "folder") {
              showToast(`Обновлена папка: ${normalized.folder.name}`, "default");
            }
            return;
          }

          if (message.type === "tv.devices" && Array.isArray(message.payload)) {
            const list = (message.payload as (TVDevice & Record<string, unknown>)[]).filter(
              (item): item is TVDevice & Record<string, unknown> => Boolean(item && typeof item.id === "string")
            );
            setTvDevices(list.map(({ id, name, type }) => ({ id, name, type })));
            // If backend embeds current playing state inside tv.devices items, hydrate it
            setTvNowPlayingByDevice((current) => {
              let changed = false;
              const next = { ...current };
              for (const dev of list) {
                const hasEmbeddedField =
                  "nowPlaying" in dev || "playNow" in dev || "currentEntry" in dev || "playing" in dev || "currentVideoId" in dev;
                const embedded = dev.nowPlaying ?? dev.playNow ?? dev.currentEntry ?? dev.playing;
                if (embedded && typeof embedded === "object") {
                  const parsed = parseTvNowPlayingPayload(embedded, dev.id);
                  if (parsed) {
                    if (parsed.state) {
                      next[parsed.deviceId] = parsed.state;
                    } else if (next[parsed.deviceId]) {
                      delete next[parsed.deviceId];
                    }
                    changed = true;
                  }
                } else if (typeof dev.currentVideoId === "string" && dev.currentVideoId) {
                  const parsed = parseTvNowPlayingPayload({ deviceId: dev.id, videoId: dev.currentVideoId }, dev.id);
                  if (parsed?.state) {
                    next[parsed.deviceId] = parsed.state;
                    changed = true;
                  }
                } else if (hasEmbeddedField && next[dev.id]) {
                  delete next[dev.id];
                  changed = true;
                }
              }
              return changed ? next : current;
            });
            return;
          }

          if (isPlayNowMessageType(message.type)) {
            const fallbackId = connectedTvIdRef.current
              || (tvDevicesRef.current.length === 1 ? tvDevicesRef.current[0].id : "");
            const parsed = parseTvNowPlayingPayload(message.payload, fallbackId);
            if (parsed) {
              setTvNowPlayingByDevice((current) => {
                const next = { ...current };
                if (parsed.state) {
                  next[parsed.deviceId] = parsed.state;
                } else {
                  delete next[parsed.deviceId];
                }
                return next;
              });
              if (!parsed.state) {
                setActiveQueueItemId((prev) => (parsed.deviceId === fallbackId ? null : prev));
              } else if (parsed.deviceId === fallbackId) {
                setActiveQueueItemId(parsed.state.entryId);
              }
            }
            return;
          }

          if (message.type === "tv.open" && message.payload && typeof message.payload === "object") {
            const cmd = message.payload as CmdOpenOnTV;
            callbacksRef.current.onOpenFromRemote?.(cmd);
          }
        } catch {
          // Ignore malformed messages.
        }
      };

      socket.onclose = () => {
        if (wsRef.current !== socket) {
          return;
        }
        wsRef.current = null;
        if (!disposed) {
          setWsConnected(false);
          scheduleReconnect();
        }
      };

      socket.onerror = () => {
        if (wsRef.current === socket) {
          socket.close();
        }
      };
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) return;
      const delay = Math.min(1500 * 2 ** Math.min(attempt, 3), 12000);
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const reconnectImmediately = () => {
      if (disposed) return;
      const current = wsRef.current;
      if (current && current.readyState === WebSocket.OPEN) {
        return;
      }
      if (current && current.readyState === WebSocket.CONNECTING) {
        wsRef.current = null;
        current.close();
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      attempt = 0;
      connect();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        reconnectImmediately();
      }
    };

    connect();
    window.addEventListener("online", reconnectImmediately);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      disposed = true;
      window.removeEventListener("online", reconnectImmediately);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      const active = wsRef.current;
      wsRef.current = null;
      active?.close();
    };
  }, [showToast]);

  const lastReportedPlayNowKeyRef = useRef<string>("");

  const reportCurrentPlaybackOnTV = useCallback((
    video: VideoFile | null,
    status: TVPlayNowStatus,
    _source: "local" | "remote" = "local"
  ) => {
    const { deviceType } = detectClientDevice();
    if (deviceType !== "tv") return;
    const isStopped = !video || status === "stopped";
    const key = isStopped ? "stopped" : `${video.id}:${status}`;
    if (key === lastReportedPlayNowKeyRef.current) return;
    // Do not send an empty stop report on initial page load before anything played.
    if (isStopped && !lastReportedPlayNowKeyRef.current) return;
    lastReportedPlayNowKeyRef.current = key;

    const deviceId = getOrCreateDeviceId();
    void reportPlayNowOnTV({
      deviceId,
      entry: isStopped ? { id: "", type: "video" } : { id: video.id, type: "video" }
    }).catch(() => {});
  }, []);

  const selectTvDevice = useCallback((deviceId: string) => {
    setConnectedTvId(deviceId);
    setIsSyncedWithTv(false);
    setActiveQueueItemId(null);
    try {
      if (deviceId) localStorage.setItem(connectedTvStorageKey, deviceId);
      else localStorage.removeItem(connectedTvStorageKey);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const sendCommandToTV = useCallback(async (device: TVDevice, mode: TVOpenMode, items: TVQueueItem[]) => {
    const entries: TVEntry[] = items.map((item) => ({
      id: item.id,
      type: item.type
    }));
    const { deviceName, deviceType } = detectClientDevice();
    const cmd: CmdOpenOnTV = {
      deviceId: device.id,
      fromDevice: {
        id: getOrCreateDeviceId(),
        name: deviceName,
        type: deviceType
      },
      mode,
      entries
    };
    await openOnTV(cmd);
    setConnectedTvId(device.id);
    try {
      localStorage.setItem(connectedTvStorageKey, device.id);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const playItemsOnTV = useCallback(async (device: TVDevice, items: TVQueueItem[], mode: "replace" | "append" = "replace") => {
    if (items.length === 0) return;
    await sendCommandToTV(device, mode, items);
    setIsSyncedWithTv(true);
    if (mode === "replace") {
      const first = items[0];
      setTvQueue(items);
      setActiveQueueItemId(first?.id ?? null);
      if (first) {
        setTvNowPlayingByDevice((current) => ({
          ...current,
          [device.id]: {
            deviceId: device.id,
            entryId: first.id,
            type: first.type,
            title: first.title,
            subtitle: first.subtitle,
            posterUrl: first.posterUrl,
            isPlaying: true,
            status: "playing",
            source: "remote",
            updatedAt: Date.now()
          }
        }));
      }
      showToast(
        items.length === 1
          ? `Запущено на «${device.name}»`
          : `Плейлист (${items.length}) запущен на «${device.name}»`,
        "success"
      );
    } else {
      setTvQueue((current) => {
        const existingIds = new Set(current.map((item) => item.id));
        const additions = items.filter((item) => !existingIds.has(item.id));
        return [...current, ...additions];
      });
      // Do not overwrite activeQueueItemId if TV is already playing a local video!
      if (!tvNowPlayingByDevice[device.id]) {
        setActiveQueueItemId((current) => current ?? items[0]?.id ?? null);
      }
      showToast(`Добавлено в очередь «${device.name}»`, "success");
    }
  }, [sendCommandToTV, showToast, tvNowPlayingByDevice]);

  const playFromQueueIndex = useCallback(async (device: TVDevice, index: number) => {
    const selected = tvQueue[index];
    if (!selected) return;
    const queueFromSelected = tvQueue.slice(index);
    await sendCommandToTV(device, "replace", queueFromSelected);
    setIsSyncedWithTv(true);
    setActiveQueueItemId(selected.id);
    setTvNowPlayingByDevice((current) => ({
      ...current,
      [device.id]: {
        deviceId: device.id,
        entryId: selected.id,
        type: selected.type,
        title: selected.title,
        subtitle: selected.subtitle,
        posterUrl: selected.posterUrl,
        isPlaying: true,
        status: "playing",
        source: "remote",
        updatedAt: Date.now()
      }
    }));
    showToast(`Запущено на «${device.name}»: ${selected.title}`, "success");
  }, [sendCommandToTV, showToast, tvQueue]);

  const syncQueueToTV = useCallback(async (device: TVDevice, items: TVQueueItem[]) => {
    await sendCommandToTV(device, "sync", items);
    setIsSyncedWithTv(true);
    if (!tvNowPlayingByDevice[device.id]) {
      setActiveQueueItemId((current) => (current && items.some((item) => item.id === current) ? current : items[0]?.id ?? null));
    }
    showToast(`Плейлист обновлён на «${device.name}»`, "success");
  }, [sendCommandToTV, showToast, tvNowPlayingByDevice]);

  const stopOnTV = useCallback(async (device: TVDevice) => {
    await sendCommandToTV(device, "stop", []);
    setIsSyncedWithTv(false);
    setActiveQueueItemId(null);
    setTvNowPlayingByDevice((current) => {
      if (!current[device.id]) return current;
      const next = { ...current };
      delete next[device.id];
      return next;
    });
    showToast(`Воспроизведение остановлено на «${device.name}»`, "default");
  }, [sendCommandToTV, showToast]);

  const disconnectFromTV = useCallback(async (options?: { stopPlayback?: boolean }) => {
    const target = connectedTv;
    if (options?.stopPlayback && target) {
      try {
        const { deviceName, deviceType } = detectClientDevice();
        await openOnTV({
          deviceId: target.id,
          fromDevice: {
            id: getOrCreateDeviceId(),
            name: deviceName,
            type: deviceType
          },
          mode: "stop",
          entries: []
        });
      } catch {
        // Still disconnect locally even if the TV already went offline.
      }
    }
    setConnectedTvId("");
    setIsSyncedWithTv(false);
    setActiveQueueItemId(null);
    if (target && options?.stopPlayback) {
      setTvNowPlayingByDevice((current) => {
        if (!current[target.id]) return current;
        const next = { ...current };
        delete next[target.id];
        return next;
      });
    }
    try {
      localStorage.removeItem(connectedTvStorageKey);
    } catch {
      // Ignore storage errors.
    }
    if (target) {
      showToast(
        options?.stopPlayback
          ? `Остановлено и отключено от «${target.name}»`
          : `Отключено от «${target.name}»`,
        "default"
      );
    }
  }, [connectedTv, showToast]);

  const addItemToQueue = useCallback((item: TVQueueItem) => {
    const exists = tvQueue.some((existing) => existing.id === item.id && existing.type === item.type);
    if (exists) return;
    setTvQueue((current) => {
      if (current.some((existing) => existing.id === item.id && existing.type === item.type)) {
        return current;
      }
      return [...current, item];
    });
    // If TV is already playing (even started locally!) or synced, append without interrupting playback
    if (activeTargetTv && (isSyncedWithTv || hasLiveTvPlayback)) {
      void sendCommandToTV(activeTargetTv, "append", [item]).catch(() => {});
      setIsSyncedWithTv(true);
      showToast(`Добавлено в очередь «${activeTargetTv.name}»: ${item.title}`, "success");
    } else {
      showToast(`Добавлено в плейлист ТВ: ${item.title}`, "default");
    }
  }, [activeTargetTv, hasLiveTvPlayback, isSyncedWithTv, sendCommandToTV, showToast, tvQueue]);

  const removeItemFromQueue = useCallback((id: string) => {
    setTvQueue((current) => {
      const next = current.filter((item) => item.id !== id);
      if (activeTargetTv && (isSyncedWithTv || hasLiveTvPlayback)) {
        void sendCommandToTV(activeTargetTv, "sync", next).catch(() => {});
      }
      return next;
    });
    setActiveQueueItemId((current) => (current === id ? null : current));
  }, [activeTargetTv, hasLiveTvPlayback, isSyncedWithTv, sendCommandToTV]);

  const toggleItemInQueue = useCallback((item: TVQueueItem) => {
    const exists = tvQueue.some((existing) => existing.id === item.id && existing.type === item.type);
    if (exists) {
      removeItemFromQueue(item.id);
      showToast(`Убрано из плейлиста: ${item.title}`, "default");
    } else {
      addItemToQueue(item);
    }
  }, [addItemToQueue, removeItemFromQueue, showToast, tvQueue]);

  const moveQueueItem = useCallback((fromIndex: number, toIndex: number) => {
    setTvQueue((current) => {
      if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= current.length || toIndex >= current.length) {
        return current;
      }
      const next = [...current];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      if (activeTargetTv && (isSyncedWithTv || hasLiveTvPlayback)) {
        void sendCommandToTV(activeTargetTv, "sync", next).catch(() => {});
      }
      return next;
    });
  }, [activeTargetTv, hasLiveTvPlayback, isSyncedWithTv, sendCommandToTV]);

  const clearQueue = useCallback(() => {
    setTvQueue([]);
    setActiveQueueItemId(null);
    if (activeTargetTv && (isSyncedWithTv || hasLiveTvPlayback)) {
      void sendCommandToTV(activeTargetTv, "sync", []).catch(() => {});
    }
  }, [activeTargetTv, hasLiveTvPlayback, isSyncedWithTv, sendCommandToTV]);

  return {
    tvDevices,
    connectedTv,
    activeTargetTv,
    connectedTvId,
    tvQueue,
    activeQueueItemId: effectiveActiveQueueItemId,
    tvNowPlaying,
    tvNowPlayingByDevice,
    isSyncedWithTv,
    wsConnected,
    toast,
    selectTvDevice,
    playItemsOnTV,
    playFromQueueIndex,
    syncQueueToTV,
    stopOnTV,
    disconnectFromTV,
    addItemToQueue,
    removeItemFromQueue,
    toggleItemInQueue,
    moveQueueItem,
    clearQueue,
    reportCurrentPlaybackOnTV
  };
}

export function TVCardNowPlayingBadge({ deviceName }: { deviceName?: string }) {
  return (
    <span
      className="video-tv-live-badge"
      title={deviceName ? `Сейчас воспроизводится на «${deviceName}»` : "Сейчас воспроизводится на ТВ"}
      aria-label={deviceName ? `Сейчас на ${deviceName}` : "Сейчас на ТВ"}
    >
      <span className="tv-eq-bars mini" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span>На ТВ</span>
    </span>
  );
}

export function TVStatusPill({
  tvDevices,
  connectedTv,
  queueCount,
  tvNowPlaying,
  wsConnected,
  onClick
}: {
  tvDevices: TVDevice[];
  connectedTv: TVDevice | null;
  queueCount: number;
  tvNowPlaying?: TVNowPlaying | null;
  wsConnected: boolean;
  onClick: () => void;
}) {
  const count = tvDevices.length;
  const playingDevice = tvNowPlaying
    ? tvDevices.find((item) => item.id === tvNowPlaying.deviceId) ?? connectedTv
    : null;
  const label = connectedTv
    ? connectedTv.name
    : playingDevice
      ? playingDevice.name
      : count > 0
        ? `ТВ · ${count}`
        : "ТВ";
  const tooltip = tvNowPlaying?.title
    ? `На «${playingDevice?.name || "ТВ"}»: ${tvNowPlaying.title}`
    : connectedTv
      ? `Подключено к «${connectedTv.name}»`
      : count > 0
        ? `Доступно телевизоров: ${count}`
        : wsConnected
          ? "Нет подключённых телевизоров"
          : "Подключение к серверу…";

  return (
    <button
      type="button"
      className={`tv-status-pill ${connectedTv || tvNowPlaying ? "connected" : count > 0 ? "has-tv" : ""}`}
      onClick={onClick}
      title={tooltip}
      aria-label={tooltip}
    >
      <Tv size={16} aria-hidden="true" />
      {tvNowPlaying?.isPlaying ? (
        <span className="tv-eq-bars mini" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      ) : (
        <span className={`tv-status-dot ${count > 0 ? "online" : wsConnected ? "" : "connecting"}`} aria-hidden="true" />
      )}
      <span className="tv-status-pill-label">{label}</span>
      {queueCount > 0 && <span className="tv-status-pill-badge">{queueCount}</span>}
    </button>
  );
}

export function TVCastCardControls({
  tvCount,
  inQueue,
  itemTitle,
  inline = false,
  onOpenCast,
  onToggleQueue
}: {
  tvCount: number;
  inQueue: boolean;
  itemTitle: string;
  inline?: boolean;
  onOpenCast: () => void;
  onToggleQueue: () => void;
}) {
  const iconSize = inline ? 14 : 15;
  return (
    <div className={`video-cast-card-actions ${inline ? "inline" : ""} ${inQueue || (!inline && tvCount > 0) ? "visible" : ""}`}>
      <button
        type="button"
        className={`video-cast-card-btn ${inQueue ? "in-queue" : ""}`}
        title={inQueue ? `Убрать «${itemTitle}» из плейлиста ТВ` : `Добавить «${itemTitle}» в плейлист ТВ`}
        aria-label={inQueue ? `Убрать «${itemTitle}» из плейлиста ТВ` : `Добавить «${itemTitle}» в плейлист ТВ`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggleQueue();
        }}
      >
        {inQueue ? <Check size={iconSize} strokeWidth={2.5} aria-hidden="true" /> : <Plus size={iconSize} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className="video-cast-card-btn"
        title={`Отправить «${itemTitle}» на телевизор`}
        aria-label={`Отправить «${itemTitle}» на телевизор`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onOpenCast();
        }}
      >
        <Tv size={iconSize} aria-hidden="true" />
      </button>
    </div>
  );
}

export function TVPlayerButton({
  connectedTv,
  tvCount,
  queueCount,
  onClick
}: {
  connectedTv: TVDevice | null;
  tvCount: number;
  queueCount: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`player-tv-button ${connectedTv || tvCount > 0 ? "has-tv" : ""}`}
      onClick={onClick}
      title="Открыть на телевизоре или управлять плейлистом ТВ"
    >
      <Tv size={17} aria-hidden="true" />
      <span className="player-tv-label">{connectedTv ? connectedTv.name : "На ТВ"}</span>
      {(queueCount > 0 || tvCount > 0) && <span className="player-tv-count">{queueCount > 0 ? queueCount : tvCount}</span>}
    </button>
  );
}

export function TVFloatingDock({
  connectedTv,
  tvDevices,
  queue,
  activeItemId,
  tvNowPlaying,
  hasBackToTop,
  collapsed = false,
  onCollapsedChange,
  onOpenModal,
  onPlayQueue,
  onStopOnTv,
  onDisconnect
}: {
  connectedTv: TVDevice | null;
  tvDevices: TVDevice[];
  queue: TVQueueItem[];
  activeItemId?: string | null;
  tvNowPlaying?: TVNowPlaying | null;
  hasBackToTop: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  onOpenModal: () => void;
  onPlayQueue: () => void;
  onStopOnTv?: (device: TVDevice) => void;
  onDisconnect: () => void;
}) {
  const [dockSwipeY, setDockSwipeY] = useState(0);
  const [isSwipingDock, setIsSwipingDock] = useState(false);
  const [isCollapsingAnim, setIsCollapsingAnim] = useState(false);
  const swipeSessionRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    engaged: boolean;
    lastY: number;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const collapseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (collapseTimerRef.current !== null) {
        window.clearTimeout(collapseTimerRef.current);
      }
    };
  }, []);

  const triggerCollapse = useCallback(() => {
    if (!onCollapsedChange) return;
    setIsSwipingDock(false);
    setIsCollapsingAnim(true);
    try {
      navigator.vibrate?.(8);
    } catch {
      // Ignore vibration restrictions.
    }
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
    }
    collapseTimerRef.current = window.setTimeout(() => {
      collapseTimerRef.current = null;
      setIsCollapsingAnim(false);
      setDockSwipeY(0);
      onCollapsedChange(true);
    }, 210);
  }, [onCollapsedChange]);

  const triggerExpand = useCallback(() => {
    if (!onCollapsedChange) return;
    setDockSwipeY(0);
    setIsSwipingDock(false);
    setIsCollapsingAnim(false);
    try {
      navigator.vibrate?.(8);
    } catch {
      // Ignore vibration restrictions.
    }
    onCollapsedChange(false);
  }, [onCollapsedChange]);

  const handleDockPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!onCollapsedChange || event.pointerType === "mouse") return;
    if (!window.matchMedia("(max-width: 860px)").matches) return;
    swipeSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      engaged: false,
      lastY: 0
    };
  };

  const handleDockPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const session = swipeSessionRef.current;
    if (!session || event.pointerId !== session.pointerId) return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;

    if (!session.engaged) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        swipeSessionRef.current = null;
        return;
      }
      if (!collapsed && dy > 10 && Math.abs(dy) > Math.abs(dx)) {
        session.engaged = true;
        setIsSwipingDock(true);
      } else if (collapsed && dy < -10 && Math.abs(dy) > Math.abs(dx)) {
        session.engaged = true;
        setIsSwipingDock(true);
      } else {
        return;
      }
    }

    if (!collapsed) {
      const clamped = dy > 0 ? dy : dy * 0.16;
      session.lastY = clamped;
      setDockSwipeY(clamped);
    } else {
      const clamped = dy < 0 ? Math.max(-44, dy * 0.7) : dy * 0.14;
      session.lastY = clamped;
      setDockSwipeY(clamped);
    }
  };

  const handleDockPointerEnd = (event: ReactPointerEvent<HTMLElement>, cancelled = false) => {
    const session = swipeSessionRef.current;
    if (!session || event.pointerId !== session.pointerId) return;
    swipeSessionRef.current = null;
    if (!session.engaged) return;

    suppressNextClickRef.current = true;
    window.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 260);

    const elapsed = Math.max(1, performance.now() - session.startTime);
    const velocity = session.lastY / elapsed;

    if (!cancelled && !collapsed && (session.lastY > 34 || (session.lastY > 16 && velocity > 0.32))) {
      triggerCollapse();
      return;
    }
    if (!cancelled && collapsed && (session.lastY < -20 || (session.lastY < -10 && velocity < -0.25))) {
      triggerExpand();
      return;
    }

    setIsSwipingDock(false);
    setDockSwipeY(0);
  };

  if (!connectedTv && queue.length === 0 && !tvNowPlaying) return null;
  const playingDevice = tvNowPlaying
    ? tvDevices.find((item) => item.id === tvNowPlaying.deviceId) ?? null
    : null;
  const targetDevice = connectedTv ?? playingDevice ?? (tvDevices.length === 1 ? tvDevices[0] : null);
  const activeIndex = activeItemId ? queue.findIndex((item) => item.id === activeItemId) : -1;
  const activeItem = activeIndex >= 0 ? queue[activeIndex] : null;
  const liveTitle = tvNowPlaying?.title || activeItem?.title || "";
  const isPausedOnTv = tvNowPlaying ? !tvNowPlaying.isPlaying : false;
  const isExternalLocalPlayback = Boolean(tvNowPlaying && !activeItem);
  const liveThumbItem: TVQueueItem | null = liveTitle
    ? activeItem ?? (tvNowPlaying
      ? {
          id: tvNowPlaying.entryId,
          type: tvNowPlaying.type,
          title: liveTitle,
          posterUrl: tvNowPlaying.posterUrl
        }
      : null)
    : null;

  const deviceLabel = targetDevice ? targetDevice.name : "Телевизор";
  let secondaryLine: string;
  if (liveTitle) {
    if (activeItem) {
      secondaryLine = `${deviceLabel} · ${activeIndex + 1} из ${queue.length}${isPausedOnTv ? " · пауза" : ""}`;
    } else {
      secondaryLine = `${deviceLabel} · ${isPausedOnTv ? "пауза" : "запущено с ТВ"}${isExternalLocalPlayback && queue.length > 0 ? ` · далее ${queue.length}` : ""}`;
    }
  } else if (queue.length > 0) {
    secondaryLine = `В очереди: ${queue.length} · нажмите для настройки`;
  } else {
    secondaryLine = "Подключено · добавьте видео или аудио";
  }

  if (collapsed) {
    const pillStyle = isSwipingDock
      ? { transform: `translate3d(0, ${dockSwipeY}px, 0)` }
      : undefined;
    return (
      <button
        type="button"
        className={`tv-floating-dock-pill ${liveTitle ? "is-live" : ""} ${isSwipingDock ? "swiping" : ""}`}
        style={pillStyle}
        onClick={() => {
          if (suppressNextClickRef.current) return;
          triggerExpand();
        }}
        onPointerDown={handleDockPointerDown}
        onPointerMove={handleDockPointerMove}
        onPointerUp={(event) => handleDockPointerEnd(event, false)}
        onPointerCancel={(event) => handleDockPointerEnd(event, true)}
        aria-label={`Развернуть панель ТВ${liveTitle ? `: ${liveTitle}` : ""}`}
        title={liveTitle ? `На ТВ: ${liveTitle}` : `Развернуть панель «${deviceLabel}»`}
      >
        <span className="tv-floating-dock-pill-icon" aria-hidden="true">
          <Tv size={16} />
        </span>
        {liveTitle && !isPausedOnTv ? (
          <span className="tv-eq-bars mini" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        ) : queue.length > 0 ? (
          <span className="tv-floating-dock-pill-count">{queue.length}</span>
        ) : null}
        <ChevronUp size={15} className="tv-floating-dock-pill-chevron" aria-hidden="true" />
      </button>
    );
  }

  const dockStyle = isSwipingDock
    ? {
        transform: `translate3d(0, ${dockSwipeY}px, 0) scale(${1 - Math.min(0.05, Math.max(0, dockSwipeY) / 1100)})`,
        opacity: Math.max(0.35, 1 - Math.max(0, dockSwipeY) / 160)
      }
    : undefined;

  return (
    <aside
      className={`tv-floating-dock ${liveTitle ? "is-live" : ""} ${hasBackToTop ? "with-back-to-top" : ""} ${isSwipingDock ? "swiping" : ""} ${isCollapsingAnim ? "collapsing" : ""}`}
      style={dockStyle}
      aria-label="Плейлист для телевизора"
      onPointerDown={handleDockPointerDown}
      onPointerMove={handleDockPointerMove}
      onPointerUp={(event) => handleDockPointerEnd(event, false)}
      onPointerCancel={(event) => handleDockPointerEnd(event, true)}
    >
      {onCollapsedChange && <span className="tv-dock-grabber" aria-hidden="true" />}
      <div className="tv-floating-dock-row">
        <button
          type="button"
          className="tv-floating-dock-main"
          onClick={() => {
            if (suppressNextClickRef.current) return;
            onOpenModal();
          }}
        >
          {liveThumbItem ? (
            <TVQueueThumb
              item={liveThumbItem}
              isActive
              isPaused={isPausedOnTv}
              isLoading={false}
              canPlay={false}
              compact
            />
          ) : (
            <span className="tv-floating-dock-icon" aria-hidden="true">
              <Tv size={17} />
            </span>
          )}
          <span className="tv-floating-dock-copy">
            <strong>{liveTitle || (targetDevice ? targetDevice.name : "Плейлист для ТВ")}</strong>
            <small>{secondaryLine}</small>
          </span>
        </button>
        {liveTitle && targetDevice && onStopOnTv ? (
          <button
            type="button"
            className="tv-floating-dock-btn ghost danger"
            onClick={() => onStopOnTv(targetDevice)}
            title={`Остановить воспроизведение на «${targetDevice.name}»`}
            aria-label={`Остановить воспроизведение на «${targetDevice.name}»`}
          >
            <Square size={12} fill="currentColor" aria-hidden="true" />
          </button>
        ) : queue.length > 0 && targetDevice ? (
          <button
            type="button"
            className="tv-floating-dock-btn"
            onClick={onPlayQueue}
            title={`Запустить плейлист на «${targetDevice.name}»`}
          >
            <Play size={13} fill="currentColor" aria-hidden="true" />
            <span>Включить</span>
          </button>
        ) : null}
        {connectedTv && (
          <button
            type="button"
            className="tv-floating-dock-btn ghost"
            onClick={onDisconnect}
            title={`Отключиться от «${connectedTv.name}»`}
            aria-label={`Отключиться от «${connectedTv.name}»`}
          >
            <Unplug size={15} aria-hidden="true" />
          </button>
        )}
        {onCollapsedChange && (
          <button
            type="button"
            className="tv-floating-dock-btn ghost tv-dock-collapse-btn"
            onClick={triggerCollapse}
            title="Свернуть панель ТВ"
            aria-label="Свернуть панель ТВ"
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>
        )}
      </div>
    </aside>
  );
}

export function VaultLiveToast({ toast }: { toast: LiveToast | null }) {
  if (!toast) return null;
  return (
    <div className={`vault-live-toast ${toast.tone === "success" ? "success" : ""}`} role="status" aria-live="polite">
      {toast.tone === "success" ? <Check size={17} aria-hidden="true" /> : <Sparkles size={17} aria-hidden="true" />}
      <span>{toast.text}</span>
    </div>
  );
}

function TVQueueThumb({
  item,
  isActive,
  isPaused,
  isLoading,
  canPlay,
  compact = false
}: {
  item: TVQueueItem;
  isActive: boolean;
  isPaused?: boolean;
  isLoading: boolean;
  canPlay: boolean;
  compact?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const posterSrc = item.type === "video" ? (item.posterUrl || getVideoPosterUrl(item.id)) : undefined;

  return (
    <span className={`tv-queue-thumb ${compact ? "compact" : ""} ${item.type === "audio" ? "audio" : ""} ${isActive ? "active" : ""}`} aria-hidden="true">
      {posterSrc && !failed ? (
        <img src={posterSrc} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
      ) : item.type === "audio" ? (
        <FileAudio size={18} />
      ) : (
        <FileVideo size={18} />
      )}
      {isLoading ? (
        <span className="tv-queue-thumb-overlay visible">
          <Loader2 size={15} className="animate-spin" />
        </span>
      ) : isActive ? (
        <span className="tv-queue-thumb-overlay visible active">
          {isPaused ? (
            <Pause size={14} fill="currentColor" />
          ) : (
            <span className="tv-eq-bars">
              <i />
              <i />
              <i />
            </span>
          )}
        </span>
      ) : canPlay ? (
        <span className="tv-queue-thumb-overlay">
          <Play size={14} fill="currentColor" />
        </span>
      ) : null}
    </span>
  );
}

export function TVCastModal({
  open,
  focusItem,
  playerPlaylistItems,
  tvDevices,
  connectedTv,
  tvQueue,
  activeQueueItemId,
  tvNowPlaying,
  tvNowPlayingByDevice,
  isSyncedWithTv,
  wsConnected,
  theme,
  onClose,
  onSelectTv,
  onPlayItems,
  onPlayFromQueue,
  onSyncQueue,
  onStopOnTv,
  onDisconnect,
  onAddItem,
  onRemoveItem,
  onMoveItem,
  onClearQueue
}: {
  open: boolean;
  focusItem: TVQueueItem | null;
  playerPlaylistItems?: TVQueueItem[];
  tvDevices: TVDevice[];
  connectedTv: TVDevice | null;
  tvQueue: TVQueueItem[];
  activeQueueItemId: string | null;
  tvNowPlaying?: TVNowPlaying | null;
  tvNowPlayingByDevice?: Record<string, TVNowPlaying>;
  isSyncedWithTv: boolean;
  wsConnected: boolean;
  theme: "classic" | "glass";
  onClose: () => void;
  onSelectTv: (deviceId: string) => void;
  onPlayItems: (device: TVDevice, items: TVQueueItem[], mode: "replace" | "append") => Promise<void>;
  onPlayFromQueue: (device: TVDevice, index: number) => Promise<void>;
  onSyncQueue: (device: TVDevice, items: TVQueueItem[]) => Promise<void>;
  onStopOnTv: (device: TVDevice) => Promise<void>;
  onDisconnect: (options?: { stopPlayback?: boolean }) => Promise<void>;
  onAddItem: (item: TVQueueItem) => void;
  onRemoveItem: (id: string) => void;
  onMoveItem: (fromIndex: number, toIndex: number) => void;
  onClearQueue: () => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [posterError, setPosterError] = useState(false);
  const [pointerDrag, setPointerDrag] = useState<{
    fromIndex: number;
    targetIndex: number;
    deltaY: number;
    draggedStep: number;
  } | null>(null);

  const modalBodyRef = useRef<HTMLDivElement | null>(null);
  const queueRowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const dragSessionRef = useRef<{
    pointerId: number;
    fromIndex: number;
    targetIndex: number;
    startClientY: number;
    lastClientY: number;
    startScrollTop: number;
    draggedStep: number;
    rects: Array<{ top: number; height: number; centerY: number }>;
  } | null>(null);

  const playingDevice = tvNowPlaying
    ? tvDevices.find((item) => item.id === tvNowPlaying.deviceId) ?? null
    : null;
  const selectedDevice = connectedTv ?? playingDevice ?? (tvDevices.length === 1 ? tvDevices[0] : null);
  const activeQueueIndex = activeQueueItemId ? tvQueue.findIndex((item) => item.id === activeQueueItemId) : -1;
  const focusAlreadyInQueue = focusItem ? tvQueue.some((item) => item.id === focusItem.id && item.type === focusItem.type) : false;
  const externalNowPlaying = tvNowPlaying && !tvQueue.some((item) => item.id === tvNowPlaying.entryId)
    ? tvNowPlaying
    : null;
  const externalNowPlayingItem: TVQueueItem | null = externalNowPlaying
    ? {
        id: externalNowPlaying.entryId,
        type: externalNowPlaying.type,
        title: externalNowPlaying.title || (externalNowPlaying.type === "audio" ? "Аудио на ТВ" : "Видео на ТВ"),
        subtitle: externalNowPlaying.subtitle,
        posterUrl: externalNowPlaying.posterUrl
      }
    : null;

  useEffect(() => {
    if (open) {
      setBusyAction(null);
      setError("");
      setPosterError(false);
      dragSessionRef.current = null;
      setPointerDrag(null);
    }
  }, [open, focusItem?.id]);

  const updateDragPosition = useCallback((clientY: number) => {
    const session = dragSessionRef.current;
    if (!session) return;
    session.lastClientY = clientY;
    const { fromIndex, startClientY, startScrollTop, draggedStep, rects } = session;
    const currentScrollTop = modalBodyRef.current?.scrollTop ?? startScrollTop;
    const rawDeltaY = (clientY - startClientY) + (currentScrollTop - startScrollTop);
    const first = rects[0];
    const last = rects[rects.length - 1];
    const origin = rects[fromIndex];
    if (!first || !last || !origin) return;

    const minDeltaY = first.top - origin.top;
    const maxDeltaY = (last.top + last.height) - (origin.top + origin.height);
    const deltaY = Math.max(minDeltaY, Math.min(maxDeltaY, rawDeltaY));
    const draggedCenterY = origin.centerY + deltaY;

    let targetIndex = fromIndex;
    if (deltaY > 0) {
      for (let i = fromIndex + 1; i < rects.length; i++) {
        if (rects[i].centerY < draggedCenterY) {
          targetIndex = i;
        } else {
          break;
        }
      }
    } else if (deltaY < 0) {
      for (let i = fromIndex - 1; i >= 0; i--) {
        if (rects[i].centerY > draggedCenterY) {
          targetIndex = i;
        } else {
          break;
        }
      }
    }

    if (targetIndex !== session.targetIndex) {
      session.targetIndex = targetIndex;
      try {
        navigator.vibrate?.(6);
      } catch {
        // Ignore vibration restrictions.
      }
    }

    setPointerDrag({
      fromIndex,
      targetIndex,
      deltaY,
      draggedStep
    });
  }, []);

  const isDraggingQueue = pointerDrag !== null;

  useEffect(() => {
    if (!isDraggingQueue) return;

    let rafId = 0;

    const autoScrollLoop = () => {
      const session = dragSessionRef.current;
      const bodyEl = modalBodyRef.current;
      if (session && bodyEl) {
        const bodyRect = bodyEl.getBoundingClientRect();
        const edgeZone = 48;
        let scrollDelta = 0;
        if (session.lastClientY < bodyRect.top + edgeZone) {
          const ratio = Math.min(1, (bodyRect.top + edgeZone - session.lastClientY) / edgeZone);
          scrollDelta = -Math.ceil(3 + ratio * 9);
        } else if (session.lastClientY > bodyRect.bottom - edgeZone) {
          const ratio = Math.min(1, (session.lastClientY - (bodyRect.bottom - edgeZone)) / edgeZone);
          scrollDelta = Math.ceil(3 + ratio * 9);
        }
        if (scrollDelta !== 0) {
          const prevScrollTop = bodyEl.scrollTop;
          bodyEl.scrollTop += scrollDelta;
          if (bodyEl.scrollTop !== prevScrollTop) {
            updateDragPosition(session.lastClientY);
          }
        }
      }
      rafId = window.requestAnimationFrame(autoScrollLoop);
    };

    rafId = window.requestAnimationFrame(autoScrollLoop);

    const handlePointerMove = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      event.preventDefault();
      updateDragPosition(event.clientY);
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (dragSessionRef.current) {
        event.preventDefault();
      }
    };

    const finishDrag = (commit: boolean, pointerId?: number) => {
      const session = dragSessionRef.current;
      if (!session) return;
      if (pointerId !== undefined && pointerId !== session.pointerId) return;
      dragSessionRef.current = null;
      setPointerDrag(null);
      if (commit && session.fromIndex !== session.targetIndex) {
        onMoveItem(session.fromIndex, session.targetIndex);
      }
    };

    const handlePointerUp = (event: PointerEvent) => finishDrag(true, event.pointerId);
    const handlePointerCancel = (event: PointerEvent) => finishDrag(false, event.pointerId);
    const handleWindowBlur = () => finishDrag(false);

    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("touchmove", handleTouchMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [isDraggingQueue, onMoveItem, updateDragPosition]);

  const handleGripPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>, index: number) => {
    if (tvQueue.length <= 1) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    const scrollTopStart = modalBodyRef.current?.scrollTop ?? 0;
    const rects: Array<{ top: number; height: number; centerY: number }> = [];
    for (let i = 0; i < tvQueue.length; i++) {
      const rowEl = queueRowRefs.current[i];
      if (!rowEl) return;
      const rect = rowEl.getBoundingClientRect();
      const top = rect.top + scrollTopStart;
      rects.push({
        top,
        height: rect.height,
        centerY: top + rect.height / 2
      });
    }

    const draggedStep = index < rects.length - 1
      ? rects[index + 1].top - rects[index].top
      : index > 0
        ? rects[index].top - rects[index - 1].top
        : rects[index].height + 2;

    event.preventDefault();
    event.stopPropagation();

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Window listeners handle tracking if pointer capture is unavailable.
    }

    try {
      navigator.vibrate?.(10);
    } catch {
      // Ignore vibration restrictions.
    }

    dragSessionRef.current = {
      pointerId: event.pointerId,
      fromIndex: index,
      targetIndex: index,
      startClientY: event.clientY,
      lastClientY: event.clientY,
      startScrollTop: scrollTopStart,
      draggedStep,
      rects
    };

    setPointerDrag({
      fromIndex: index,
      targetIndex: index,
      deltaY: 0,
      draggedStep
    });
  }, [tvQueue.length]);

  const [sheetDrag, setSheetDrag] = useState<{ y: number; dragging: boolean; dismissing: boolean }>({
    y: 0,
    dragging: false,
    dismissing: false
  });
  const controlsBlockRef = useRef<HTMLDivElement | null>(null);
  const sheetSwipeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    engaged: boolean;
    lastY: number;
    captureEl: HTMLElement | null;
  } | null>(null);
  const suppressSheetClickRef = useRef(false);
  const sheetDismissTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      if (sheetDismissTimerRef.current !== null) {
        window.clearTimeout(sheetDismissTimerRef.current);
        sheetDismissTimerRef.current = null;
      }
      sheetSwipeRef.current = null;
      setSheetDrag({ y: 0, dragging: false, dismissing: false });
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (sheetDismissTimerRef.current !== null) {
        window.clearTimeout(sheetDismissTimerRef.current);
      }
    };
  }, []);

  const handleSheetPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!window.matchMedia("(max-width: 640px)").matches) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    sheetSwipeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      engaged: false,
      lastY: 0,
      captureEl: event.currentTarget
    };
  };

  const handleSheetPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const session = sheetSwipeRef.current;
    if (!session || event.pointerId !== session.pointerId) return;
    const dx = event.clientX - session.startX;
    const rawDy = event.clientY - session.startY;

    if (!session.engaged) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(rawDy)) {
        sheetSwipeRef.current = null;
        return;
      }
      const controlsScrollTop = controlsBlockRef.current?.scrollTop ?? 0;
      if (rawDy < -10) {
        // User is scrolling downward inside controls block if scrollable; do not engage dismiss
        if (controlsScrollTop > 0) {
          sheetSwipeRef.current = null;
          return;
        }
      }
      if (rawDy > 8 && Math.abs(rawDy) > Math.abs(dx) && controlsScrollTop <= 0) {
        session.engaged = true;
        try {
          session.captureEl?.setPointerCapture(event.pointerId);
        } catch {
          // Ignore if pointer capture is unavailable.
        }
      } else {
        return;
      }
    }

    const dy = rawDy >= 0 ? rawDy : rawDy * 0.16;
    session.lastY = dy;
    setSheetDrag({ y: dy, dragging: true, dismissing: false });
  };

  const handleSheetPointerEnd = (event: ReactPointerEvent<HTMLElement>, cancelled = false) => {
    const session = sheetSwipeRef.current;
    if (!session || event.pointerId !== session.pointerId) return;
    sheetSwipeRef.current = null;
    if (!session.engaged) return;

    suppressSheetClickRef.current = true;
    window.setTimeout(() => {
      suppressSheetClickRef.current = false;
    }, 240);

    const elapsed = Math.max(1, performance.now() - session.startTime);
    const velocity = session.lastY / elapsed;

    if (!cancelled && (session.lastY > 92 || (session.lastY > 30 && velocity > 0.42))) {
      setSheetDrag({ y: window.innerHeight, dragging: false, dismissing: true });
      sheetDismissTimerRef.current = window.setTimeout(() => {
        sheetDismissTimerRef.current = null;
        onClose();
      }, 220);
      return;
    }

    setSheetDrag({ y: 0, dragging: false, dismissing: false });
  };

  const handleSheetClickCapture = (event: ReactMouseEvent<HTMLElement>) => {
    if (suppressSheetClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  async function runAction(actionKey: string, task: () => Promise<void>, closeAfter = false) {
    setBusyAction(actionKey);
    setError("");
    try {
      await task();
      if (closeAfter) {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось выполнить команду на телевизоре.");
    } finally {
      setBusyAction(null);
    }
  }

  const sheetDialogStyle = sheetDrag.dragging || sheetDrag.dismissing || sheetDrag.y !== 0
    ? {
        transform: sheetDrag.dismissing
          ? "translate3d(0, 100%, 0)"
          : `translate3d(0, ${sheetDrag.y}px, 0)`
      }
    : undefined;
  const sheetOverlayStyle = sheetDrag.dismissing
    ? { opacity: 0 }
    : sheetDrag.dragging && sheetDrag.y > 0
      ? { opacity: Math.max(0.12, 1 - sheetDrag.y / 360) }
      : undefined;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className={`tv-cast-overlay ${sheetDrag.dragging ? "swiping" : ""} ${sheetDrag.dismissing ? "dismissing" : ""}`}
          style={sheetOverlayStyle}
        />
        <DialogPrimitive.Content
          className={`tv-cast-dialog theme-${theme} ${sheetDrag.dragging ? "swiping" : ""} ${sheetDrag.dismissing ? "dismissing" : ""}`}
          style={sheetDialogStyle}
          aria-describedby={undefined}
        >
          <div
            className="tv-cast-sheet-grip-zone"
            onPointerDown={handleSheetPointerDown}
            onPointerMove={handleSheetPointerMove}
            onPointerUp={(event) => handleSheetPointerEnd(event, false)}
            onPointerCancel={(event) => handleSheetPointerEnd(event, true)}
            onClickCapture={handleSheetClickCapture}
          >
            <div className="tv-cast-sheet-handle" aria-hidden="true" />
            <header className="tv-cast-header">
              <div className="tv-cast-title-wrap">
                <span className="tv-cast-icon-badge" aria-hidden="true">
                  <Tv size={20} />
                </span>
                <div>
                  <DialogPrimitive.Title asChild>
                    <h2>Управление ТВ и плейлист</h2>
                  </DialogPrimitive.Title>
                  <span className="tv-cast-subtitle">
                    <span className={`tv-status-dot ${tvDevices.length > 0 ? "online" : wsConnected ? "" : "connecting"}`} />
                    {selectedDevice
                      ? `Выбрано: ${selectedDevice.name}`
                      : tvDevices.length > 0
                        ? `Доступно ТВ: ${tvDevices.length}`
                        : wsConnected
                          ? "Сервер подключён · ожидание ТВ"
                          : "Подключение к серверу…"}
                  </span>
                </div>
              </div>
              <DialogPrimitive.Close asChild>
                <button type="button" className="tv-cast-close" aria-label="Закрыть">
                  <X size={18} />
                </button>
              </DialogPrimitive.Close>
            </header>

            <div className="tv-cast-controls-block" ref={controlsBlockRef}>
            {/* Section 1: TV Devices Selector */}
            <section className="tv-cast-section" aria-label="Устройства ТВ">
              <div className="tv-cast-section-head">
                <h3>Устройства</h3>
              </div>
              {tvDevices.length === 0 ? (
                <div className="tv-cast-empty">
                  <span className="tv-cast-empty-icon" aria-hidden="true">
                    <Tv size={22} />
                  </span>
                  <strong>Телевизоры пока не найдены</strong>
                  <p>
                    Откройте Video Vault на телевизоре — устройство появится здесь автоматически. Плейлист можно собрать заранее.
                  </p>
                </div>
              ) : (
                <>
                  <div className="tv-device-chips">
                    {tvDevices.map((device) => {
                      const isSelected = selectedDevice?.id === device.id;
                      const deviceNowPlaying = tvNowPlayingByDevice?.[device.id];
                      return (
                        <button
                          key={device.id}
                          type="button"
                          className={`tv-device-chip ${isSelected ? "selected" : ""}`}
                          onClick={() => onSelectTv(device.id)}
                        >
                          <Tv size={16} aria-hidden="true" />
                          <span>{device.name || "Телевизор"}</span>
                          {deviceNowPlaying?.isPlaying ? (
                            <span className="tv-eq-bars mini" aria-hidden="true">
                              <i />
                              <i />
                              <i />
                            </span>
                          ) : (
                            <span className="tv-status-dot online" aria-hidden="true" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {connectedTv && (
                    <div className="tv-connected-bar">
                      <span className="tv-connected-bar-status">
                        <span className="tv-status-dot online" />
                        Подключено: {connectedTv.name}
                      </span>
                      <div className="tv-connected-bar-actions">
                        <button
                          type="button"
                          className="tv-small-action-btn danger"
                          disabled={Boolean(busyAction)}
                          onClick={() => void runAction("stop", () => onStopOnTv(connectedTv))}
                          title="Остановить воспроизведение на телевизоре"
                        >
                          <Square size={12} fill="currentColor" aria-hidden="true" />
                          <span>Стоп</span>
                        </button>
                        <button
                          type="button"
                          className="tv-small-action-btn"
                          disabled={Boolean(busyAction)}
                          onClick={() => void runAction("disconnect", () => onDisconnect({ stopPlayback: false }))}
                          title="Отвязать управление от этого телевизора"
                        >
                          <Unplug size={13} aria-hidden="true" />
                          <span>Отключиться</span>
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>

            {/* Section 2: Focused Media Item Quick Actions */}
            {focusItem && (
              <section className="tv-cast-focus-card" aria-label="Выбранный файл">
                <div className="tv-cast-video-preview">
                  <div className="tv-cast-video-thumb">
                    {focusItem.posterUrl && !posterError ? (
                      <img src={focusItem.posterUrl} alt="" onError={() => setPosterError(true)} />
                    ) : focusItem.type === "audio" ? (
                      <FileAudio size={24} />
                    ) : (
                      <FileVideo size={24} />
                    )}
                  </div>
                  <div className="tv-cast-video-meta">
                    <strong title={focusItem.title}>{focusItem.title}</strong>
                    <span>{focusItem.subtitle || (focusItem.type === "audio" ? "Аудиофайл" : "Видеофайл")}</span>
                  </div>
                </div>
                <div className="tv-cast-quick-actions">
                  <button
                    type="button"
                    className="tv-btn-primary"
                    disabled={!selectedDevice || Boolean(busyAction)}
                    onClick={() => {
                      if (!selectedDevice) return;
                      void runAction("play-focus", () => onPlayItems(selectedDevice, [focusItem], "replace"), true);
                    }}
                  >
                    {busyAction === "play-focus" ? <Loader2 size={15} className="animate-spin" /> : <Play size={14} fill="currentColor" />}
                    <span>Включить сейчас</span>
                  </button>
                  <button
                    type="button"
                    className="tv-btn-secondary"
                    disabled={Boolean(busyAction)}
                    onClick={() => {
                      if (selectedDevice && (isSyncedWithTv || Boolean(tvNowPlaying)) && !focusAlreadyInQueue) {
                        void runAction("append-focus", () => onPlayItems(selectedDevice, [focusItem], "append"));
                      } else if (focusAlreadyInQueue) {
                        onRemoveItem(focusItem.id);
                      } else {
                        onAddItem(focusItem);
                      }
                    }}
                  >
                    {focusAlreadyInQueue ? <Check size={15} /> : <ListPlus size={15} />}
                    <span>{focusAlreadyInQueue ? "В плейлисте (убрать)" : "В плейлист"}</span>
                  </button>
                </div>
                {playerPlaylistItems && playerPlaylistItems.length > 1 && selectedDevice && (
                  <button
                    type="button"
                    className="tv-btn-secondary"
                    disabled={Boolean(busyAction)}
                    onClick={() => void runAction("play-player-queue", () => onPlayItems(selectedDevice, playerPlaylistItems, "replace"), true)}
                  >
                    <Play size={14} fill="currentColor" />
                    <span>Отправить весь плейлист плеера ({playerPlaylistItems.length})</span>
                  </button>
                )}
              </section>
            )}

            {error && <p className="tv-cast-error" role="alert">{error}</p>}

            {/* Section 2.5: Live Now Playing on TV when started directly on TV (outside remote playlist) */}
            {externalNowPlaying && externalNowPlayingItem && (
              <section className="tv-now-playing-card" aria-label="Сейчас на телевизоре">
                <div className="tv-now-playing-head">
                  <span className="tv-queue-playing-badge">
                    {externalNowPlaying.isPlaying ? "Сейчас на ТВ" : "На паузе на ТВ"}
                  </span>
                  <span className="tv-now-playing-origin">
                    {externalNowPlaying.source === "remote" ? "С другого устройства" : "Запущено с ТВ"}
                  </span>
                </div>
                <div className="tv-now-playing-body">
                  <TVQueueThumb
                    item={externalNowPlayingItem}
                    isActive
                    isPaused={!externalNowPlaying.isPlaying}
                    isLoading={false}
                    canPlay={false}
                  />
                  <div className="tv-queue-item-text">
                    <strong title={externalNowPlayingItem.title}>{externalNowPlayingItem.title}</strong>
                    <small>
                      {externalNowPlayingItem.subtitle || "Новые видео из плейлиста встанут следом и не прервут просмотр"}
                    </small>
                  </div>
                  {selectedDevice && (
                    <button
                      type="button"
                      className="tv-small-action-btn danger"
                      disabled={Boolean(busyAction)}
                      onClick={() => void runAction("stop-now-playing", () => onStopOnTv(selectedDevice))}
                      title="Остановить воспроизведение на телевизоре"
                    >
                      <Square size={11} fill="currentColor" aria-hidden="true" />
                      <span>Стоп</span>
                    </button>
                  )}
                </div>
              </section>
            )}
            </div>
          </div>

          {/* Section 3: Dedicated Scrollable Playlist Queue */}
          <section className="tv-cast-section tv-cast-queue-section" aria-label="Плейлист для телевизора">
            <div
              className="tv-cast-section-head tv-cast-queue-head"
              onPointerDown={handleSheetPointerDown}
              onPointerMove={handleSheetPointerMove}
              onPointerUp={(event) => handleSheetPointerEnd(event, false)}
              onPointerCancel={(event) => handleSheetPointerEnd(event, true)}
              onClickCapture={handleSheetClickCapture}
            >
              <h3>
                {externalNowPlaying
                  ? `Далее в очереди (${tvQueue.length})`
                  : activeQueueIndex >= 0
                    ? `Плейлист · ${activeQueueIndex + 1} из ${tvQueue.length}`
                    : `Плейлист (${tvQueue.length})`}
              </h3>
              {tvQueue.length > 0 && (
                <button type="button" className="tv-cast-text-btn danger" onClick={onClearQueue}>
                  <Trash2 size={13} aria-hidden="true" />
                  <span>Очистить</span>
                </button>
              )}
            </div>

            {tvQueue.length === 0 ? (
              <div className="tv-cast-empty">
                <strong>{externalNowPlaying ? "Очередь далее пуста" : "Плейлист пока пуст"}</strong>
                <p>
                  {externalNowPlaying
                    ? "Нажимайте «+» на видео или аудио — они добавятся следом и не прервут то, что сейчас идёт на ТВ."
                    : "Нажимайте «+» на карточках видео и аудиофайлов, чтобы собрать очередь воспроизведения для телевизора."}
                </p>
              </div>
            ) : (
              <div className={`tv-queue-list ${isDraggingQueue ? "is-reordering" : ""}`} ref={modalBodyRef} role="list">
                  {tvQueue.map((item, index) => {
                    const isActive = activeQueueItemId === item.id;
                    const isActivePaused = isActive && Boolean(tvNowPlaying && !tvNowPlaying.isPlaying);
                    const rowActionKey = `play-row-${item.id}`;
                    const isLoadingRow = busyAction === rowActionKey;
                    const isDraggedRow = pointerDrag?.fromIndex === index;
                    let rowTranslateY = 0;
                    if (pointerDrag) {
                      if (isDraggedRow) {
                        rowTranslateY = pointerDrag.deltaY;
                      } else if (
                        pointerDrag.fromIndex < pointerDrag.targetIndex &&
                        index > pointerDrag.fromIndex &&
                        index <= pointerDrag.targetIndex
                      ) {
                        rowTranslateY = -pointerDrag.draggedStep;
                      } else if (
                        pointerDrag.fromIndex > pointerDrag.targetIndex &&
                        index >= pointerDrag.targetIndex &&
                        index < pointerDrag.fromIndex
                      ) {
                        rowTranslateY = pointerDrag.draggedStep;
                      }
                    }
                    const rowStyle = pointerDrag
                      ? {
                          transform: isDraggedRow
                            ? `translate3d(0, ${rowTranslateY}px, 0) scale(1.015)`
                            : `translate3d(0, ${rowTranslateY}px, 0)`
                        }
                      : undefined;
                    return (
                    <div
                      key={`${item.type}-${item.id}`}
                      ref={(node) => {
                        queueRowRefs.current[index] = node;
                      }}
                      role="listitem"
                      aria-current={isActive ? "true" : undefined}
                      className={`tv-queue-row ${isActive ? "active" : ""} ${isDraggedRow ? "dragging-active" : isDraggingQueue ? "drag-shifting" : ""}`}
                      style={rowStyle}
                    >
                      <button
                        type="button"
                        className="tv-queue-grip"
                        disabled={tvQueue.length <= 1}
                        onPointerDown={(event) => handleGripPointerDown(event, index)}
                        title="Перетащить для изменения порядка"
                        aria-label={`Перетащить «${item.title}»`}
                      >
                        <GripVertical size={16} />
                      </button>
                      <span className={`tv-queue-index ${isActive ? "active" : ""}`}>
                        {isActive
                          ? (isActivePaused ? <Pause size={11} fill="currentColor" aria-hidden="true" /> : <Play size={11} fill="currentColor" aria-hidden="true" />)
                          : index + 1}
                      </span>
                      <button
                        type="button"
                        className="tv-queue-play-trigger"
                        disabled={!selectedDevice || Boolean(busyAction)}
                        onClick={() => {
                          if (!selectedDevice) return;
                          void runAction(rowActionKey, () => onPlayFromQueue(selectedDevice, index));
                        }}
                        title={selectedDevice ? `Запустить «${item.title}» на «${selectedDevice.name}»` : "Выберите телевизор для запуска"}
                      >
                        <TVQueueThumb
                          item={item}
                          isActive={isActive}
                          isPaused={isActivePaused}
                          isLoading={isLoadingRow}
                          canPlay={Boolean(selectedDevice)}
                        />
                        <div className="tv-queue-item-text">
                          <strong title={item.title}>{item.title}</strong>
                          <span className="tv-queue-item-subrow">
                            {isActive && (
                              <span className="tv-queue-playing-badge">
                                {isActivePaused ? "На паузе на ТВ" : "Сейчас на ТВ"}
                              </span>
                            )}
                            {item.subtitle && <small>{item.subtitle}</small>}
                          </span>
                        </div>
                      </button>
                      <div className="tv-queue-row-controls">
                        <button
                          type="button"
                          className="tv-queue-icon-btn"
                          disabled={index === 0}
                          onClick={() => onMoveItem(index, index - 1)}
                          title="Поднять выше"
                          aria-label={`Поднять «${item.title}» выше`}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          type="button"
                          className="tv-queue-icon-btn"
                          disabled={index === tvQueue.length - 1}
                          onClick={() => onMoveItem(index, index + 1)}
                          title="Опустить ниже"
                          aria-label={`Опустить «${item.title}» ниже`}
                        >
                          <ArrowDown size={14} />
                        </button>
                        <button
                          type="button"
                          className="tv-queue-icon-btn danger"
                          onClick={() => onRemoveItem(item.id)}
                          title="Убрать из плейлиста"
                          aria-label={`Убрать «${item.title}» из плейлиста`}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </div>
                    );
                  })}
              </div>
            )}
          </section>

          {tvQueue.length > 0 && selectedDevice && (
            <footer className="tv-queue-footer">
              <button
                type="button"
                className="tv-btn-primary"
                disabled={Boolean(busyAction)}
                onClick={() => void runAction("play-queue", () => onPlayItems(selectedDevice, tvQueue, "replace"), true)}
              >
                {busyAction === "play-queue" ? <Loader2 size={15} className="animate-spin" /> : <Play size={14} fill="currentColor" />}
                <span>Запустить плейлист ({tvQueue.length})</span>
              </button>
              <button
                type="button"
                className="tv-btn-secondary"
                disabled={Boolean(busyAction)}
                onClick={() => void runAction("sync-queue", () => onSyncQueue(selectedDevice, tvQueue))}
                title="Обновить порядок и состав очереди на ТВ без перезапуска текущего видео"
              >
                {busyAction === "sync-queue" ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={14} />}
                <span>Обновить очередь</span>
              </button>
            </footer>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
