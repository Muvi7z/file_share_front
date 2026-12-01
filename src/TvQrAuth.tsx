import "./tv-qr-auth.css";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import jsQR from "jsqr";
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  ImageUp,
  Keyboard,
  Loader2,
  LogIn,
  QrCode,
  Tv,
  X
} from "lucide-react";
import { ApiError, approveTvQrAuth } from "./api";
import type { AdminSession } from "./types";

export function extractTvAuthCode(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;

  if (trimmed.includes("tvAuth=") || /^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      const param = parsed.searchParams.get("tvAuth");
      if (param) {
        candidate = param.trim();
      }
    } catch {
      const match = trimmed.match(/[?&]tvAuth=(\d+)/i);
      if (match?.[1]) {
        candidate = match[1];
      }
    }
  }

  const digits = candidate.replace(/[\s-]+/g, "");
  if (!/^\d{1,12}$/.test(digits)) {
    return null;
  }

  const numeric = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    return null;
  }

  return numeric;
}

export function formatTvAuthCode(code: number): string {
  if (code >= 0 && code < 1_000_000) {
    const padded = String(code).padStart(6, "0");
    return `${padded.slice(0, 3)} ${padded.slice(3)}`;
  }
  return String(code);
}

function getApproveErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      return "Сессия истекла или нет прав доступа. Войдите в аккаунт заново.";
    }
    if (error.status === 404 || error.status === 410 || error.status >= 500) {
      return "Код недействителен, уже использован или истёк. Обновите QR-код на телевизоре и попробуйте снова.";
    }
    return error.message;
  }
  return error instanceof Error ? error.message : "Не удалось подтвердить вход на ТВ.";
}

async function decodeQrFromImageFile(file: File): Promise<string | null> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Не удалось прочитать изображение"));
      el.src = objectUrl;
    });

    const maxSide = 1280;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;

    ctx.drawImage(img, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    const decoded = jsQR(imageData.data, width, height, { inversionAttempts: "attemptBoth" });
    return decoded?.data ?? null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function TvQrLoginBanner({
  code,
  onDismiss
}: {
  code: number;
  onDismiss: () => void;
}) {
  return (
    <div className="tv-qr-login-banner" role="status">
      <div className="tv-qr-login-banner-left">
        <Tv size={18} aria-hidden="true" />
        <span>
          Войдите в аккаунт, чтобы подтвердить вход на ТВ (код <strong>{formatTvAuthCode(code)}</strong>)
        </span>
      </div>
      <button
        type="button"
        className="tv-qr-login-banner-dismiss"
        onClick={onDismiss}
        aria-label="Отменить вход на ТВ"
        title="Отменить вход на ТВ"
      >
        <X size={15} />
      </button>
    </div>
  );
}

export function TvQrAuthModal({
  open,
  initialCode,
  session,
  theme,
  onClose,
  onRequireLogin,
  onApproved
}: {
  open: boolean;
  initialCode: number | null;
  session: AdminSession | null;
  theme: "classic" | "glass";
  onClose: () => void;
  onRequireLogin: (code: number) => void;
  onApproved?: (code: number) => void;
}) {
  const [selectedCode, setSelectedCode] = useState<number | null>(initialCode);
  const [scanTab, setScanTab] = useState<"camera" | "manual">("camera");
  const [manualInput, setManualInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState(false);

  const [cameraState, setCameraState] = useState<"idle" | "starting" | "active" | "unsupported" | "error">("idle");
  const [cameraError, setCameraError] = useState("");
  const [decodingPhoto, setDecodingPhoto] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      stopCamera();
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setSelectedCode(initialCode);
      setApproved(false);
      setError("");
      setBusy(false);
      setManualInput("");
      setScanTab("camera");
    } else if (initialCode !== null && !approved) {
      setSelectedCode(initialCode);
    }
  }, [open, initialCode, approved, stopCamera]);

  const shouldRunCamera = open && selectedCode === null && !approved && scanTab === "camera";

  useEffect(() => {
    if (!shouldRunCamera) {
      stopCamera();
      setCameraState("idle");
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraState("unsupported");
      setCameraError(
        window.isSecureContext
          ? "Браузер не поддерживает доступ к камере."
          : "Прямой доступ к камере в браузере требует HTTPS. Сфотографируйте QR-код кнопкой ниже или введите код вручную."
      );
      return;
    }

    let cancelled = false;
    setCameraState("starting");
    setCameraError("");

    void navigator.mediaDevices
      .getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      })
      .then(async (stream) => {
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        if (cancelled) return;
        setCameraState("active");

        const scanFrame = () => {
          if (cancelled) return;
          const v = videoRef.current;
          const canvas = canvasRef.current;
          if (v && canvas && v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && v.videoWidth > 0 && v.videoHeight > 0) {
            const targetW = Math.min(720, v.videoWidth);
            const scale = targetW / v.videoWidth;
            const targetH = Math.max(1, Math.round(v.videoHeight * scale));
            if (canvas.width !== targetW || canvas.height !== targetH) {
              canvas.width = targetW;
              canvas.height = targetH;
            }
            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(v, 0, 0, targetW, targetH);
              const imageData = ctx.getImageData(0, 0, targetW, targetH);
              const decoded = jsQR(imageData.data, targetW, targetH, { inversionAttempts: "dontInvert" });
              if (decoded?.data) {
                const parsedCode = extractTvAuthCode(decoded.data);
                if (parsedCode !== null) {
                  stopCamera();
                  setError("");
                  setSelectedCode(parsedCode);
                  return;
                }
              }
            }
          }
          rafRef.current = window.requestAnimationFrame(scanFrame);
        };

        rafRef.current = window.requestAnimationFrame(scanFrame);
      })
      .catch((err) => {
        if (cancelled) return;
        setCameraState("error");
        const msg = err instanceof Error && err.name === "NotAllowedError"
          ? "Доступ к камере запрещён. Разрешите камеру в настройках браузера или выберите фото QR / ручной ввод."
          : "Не удалось включить камеру. Можно сфотографировать QR-код или ввести код вручную.";
        setCameraError(msg);
      });

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [shouldRunCamera, stopCamera]);

  const handlePhotoSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setDecodingPhoto(true);
    setError("");
    try {
      const decodedText = await decodeQrFromImageFile(file);
      const parsedCode = extractTvAuthCode(decodedText);
      if (parsedCode === null) {
        setError("Не удалось распознать QR-код Video Vault на фото. Попробуйте сделать кадр ближе или введите код вручную.");
        return;
      }
      stopCamera();
      setSelectedCode(parsedCode);
    } catch {
      setError("Не удалось обработать фотографию. Попробуйте ввести код вручную.");
    } finally {
      setDecodingPhoto(false);
    }
  };

  const handleManualSubmit = (event: FormEvent) => {
    event.preventDefault();
    const parsedCode = extractTvAuthCode(manualInput);
    if (parsedCode === null) {
      setError("Введите цифровой код с экрана телевизора.");
      return;
    }
    setError("");
    setSelectedCode(parsedCode);
  };

  const handleApprove = async () => {
    if (selectedCode === null || busy) return;
    if (!session) {
      onRequireLogin(selectedCode);
      return;
    }

    setBusy(true);
    setError("");
    try {
      await approveTvQrAuth(selectedCode);
      setApproved(true);
      onApproved?.(selectedCode);
    } catch (err) {
      setError(getApproveErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResetToScanner = () => {
    setSelectedCode(null);
    setApproved(false);
    setError("");
    setManualInput("");
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="tv-qr-overlay" />
        <DialogPrimitive.Content className={`tv-qr-dialog theme-${theme}`}>
          <div className="tv-qr-head">
            <div className="tv-qr-head-title">
              <span className="tv-qr-head-icon">
                {selectedCode !== null ? <Tv size={20} /> : <QrCode size={20} />}
              </span>
              <div>
                <DialogPrimitive.Title asChild>
                  <h2>{approved ? "Вход выполнен" : selectedCode !== null ? "Подтверждение входа на ТВ" : "Вход на ТВ по QR"}</h2>
                </DialogPrimitive.Title>
                <DialogPrimitive.Description asChild>
                  <p>
                    {approved
                      ? "Телевизор получил доступ к аккаунту"
                      : selectedCode !== null
                        ? "Проверьте код на экране телевизора"
                        : "Отсканируйте QR-код на ТВ или введите код"}
                  </p>
                </DialogPrimitive.Description>
              </div>
            </div>
            <button type="button" className="tv-qr-close" onClick={onClose} aria-label="Закрыть">
              <X size={18} />
            </button>
          </div>

          {approved ? (
            <div className="tv-qr-success">
              <div className="tv-qr-success-icon">
                <CheckCircle2 size={30} />
              </div>
              <h3>Вход на ТВ подтверждён</h3>
              <p>
                Аккаунт <strong>{session?.login}</strong> подключён. Телевизор автоматически откроет медиатеку через пару секунд.
              </p>
              <button type="button" className="tv-qr-btn-primary" onClick={onClose}>
                Готово
              </button>
            </div>
          ) : selectedCode !== null ? (
            <>
              <div className="tv-qr-code-card">
                <span className="tv-qr-code-label">Код с экрана ТВ</span>
                <div className="tv-qr-code-value">{formatTvAuthCode(selectedCode)}</div>
              </div>

              {session ? (
                <div className="tv-qr-account-row">
                  <span>Войти как</span>
                  <strong>
                    {session.login} {session.role === "admin" ? "· Админ" : ""}
                  </strong>
                </div>
              ) : null}

              <p className="tv-qr-hint">
                Подтверждайте вход только если вы сами открыли этот QR-код на своём телевизоре.
              </p>

              {error && (
                <div className="tv-qr-error" role="alert">
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{error}</span>
                </div>
              )}

              <div className="tv-qr-actions">
                {session ? (
                  <button
                    type="button"
                    className="tv-qr-btn-primary"
                    disabled={busy}
                    onClick={() => void handleApprove()}
                  >
                    {busy ? <Loader2 size={17} className="animate-spin" /> : <Tv size={17} />}
                    <span>{busy ? "Подтверждаем…" : "Подтвердить вход на ТВ"}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="tv-qr-btn-primary"
                    onClick={() => onRequireLogin(selectedCode)}
                  >
                    <LogIn size={17} />
                    <span>Войти в аккаунт для подтверждения</span>
                  </button>
                )}

                <button
                  type="button"
                  className="tv-qr-btn-secondary"
                  disabled={busy}
                  onClick={handleResetToScanner}
                >
                  <QrCode size={16} />
                  <span>Ввести или отсканировать другой код</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="tv-qr-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={scanTab === "camera"}
                  className={`tv-qr-tab ${scanTab === "camera" ? "active" : ""}`}
                  onClick={() => { setError(""); setScanTab("camera"); }}
                >
                  <Camera size={15} />
                  <span>Камера</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scanTab === "manual"}
                  className={`tv-qr-tab ${scanTab === "manual" ? "active" : ""}`}
                  onClick={() => { setError(""); setScanTab("manual"); }}
                >
                  <Keyboard size={15} />
                  <span>Ввести код</span>
                </button>
              </div>

              {error && (
                <div className="tv-qr-error" role="alert">
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{error}</span>
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => void handlePhotoSelected(e)}
              />
              <canvas ref={canvasRef} hidden />

              {scanTab === "camera" ? (
                <>
                  <div className="tv-qr-scanner-box">
                    <video
                      ref={videoRef}
                      className="tv-qr-video"
                      playsInline
                      muted
                      style={{ display: cameraState === "active" ? "block" : "none" }}
                    />
                    {cameraState === "active" && <div className="tv-qr-frame" aria-hidden="true" />}

                    {cameraState === "starting" && (
                      <div className="tv-qr-scanner-placeholder">
                        <Loader2 size={26} className="animate-spin" />
                        <span>Запускаем камеру…</span>
                      </div>
                    )}

                    {(cameraState === "unsupported" || cameraState === "error") && (
                      <div className="tv-qr-scanner-placeholder">
                        <Camera size={28} />
                        <strong>Живой сканер недоступен</strong>
                        <span>{cameraError}</span>
                      </div>
                    )}
                  </div>

                  <div className="tv-qr-actions">
                    <button
                      type="button"
                      className={cameraState === "active" ? "tv-qr-btn-secondary" : "tv-qr-btn-primary"}
                      disabled={decodingPhoto}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {decodingPhoto ? <Loader2 size={16} className="animate-spin" /> : <ImageUp size={16} />}
                      <span>{decodingPhoto ? "Распознаём QR…" : "Сфотографировать / выбрать фото QR"}</span>
                    </button>
                    <button
                      type="button"
                      className="tv-qr-btn-secondary"
                      onClick={() => { setError(""); setScanTab("manual"); }}
                    >
                      <Keyboard size={16} />
                      <span>Ввести 6-значный код вручную</span>
                    </button>
                  </div>
                </>
              ) : (
                <form className="tv-qr-manual-form" onSubmit={handleManualSubmit}>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    className="tv-qr-manual-input"
                    placeholder="000 000"
                    value={manualInput}
                    onChange={(e) => {
                      setError("");
                      setManualInput(e.target.value);
                    }}
                    autoFocus
                  />
                  <p className="tv-qr-hint" style={{ marginBottom: 4 }}>
                    Введите код, который отображается на экране входа в приложении на телевизоре.
                  </p>
                  <button type="submit" className="tv-qr-btn-primary">
                    <Tv size={17} />
                    <span>Продолжить</span>
                  </button>
                </form>
              )}
            </>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
