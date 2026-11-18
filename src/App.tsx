import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { PreferenceControls, useI18n } from "./lib/i18n";
import { fmtSize, isShell } from "./lib/format";
import { CloseIcon, FolderOpenIcon, MaxIcon, MinIcon } from "./components/icons";

interface ImageFile {
  name: string;
  path: string;
  size: number;
  ext: string;
  modified: number;
}

type Toast = { kind: "ok" | "bad"; text: string } | null;

const MIN_SCALE = 0.08;
const MAX_SCALE = 8;

function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : ".";
}

export default function App() {
  const { t, td } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  const [files, setFiles] = useState<ImageFile[]>([]);
  const [index, setIndex] = useState(-1);
  const [scale, setScale] = useState(1);
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  const [rotate, setRotate] = useState(0);
  const [dims, setDims] = useState({ w: 0, h: 0 });
  const [info, setInfo] = useState(false);
  const [slideshow, setSlideshow] = useState(false);
  const [dropOver, setDropOver] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);

  const current = index >= 0 ? files[index] : null;

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(id);
  }, [toast]);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  const reset = useCallback(() => {
    setScale(1);
    setTx(0);
    setTy(0);
    setRotate(0);
  }, []);

  const openPath = useCallback(
    async (path: string) => {
      if (!isShell()) {
        notify("bad", t("预览模式：需要桌面外壳才能打开本地图片"));
        return;
      }
      const list = await invoke<ImageFile[]>("list_images", { dir: dirOf(path) }).catch(() => []);
      const target = list.some((f) => f.path === path)
        ? list
        : [{ name: path.split(/[\\/]/).pop() ?? path, path, size: 0, ext: "", modified: 0 }, ...list];
      setFiles(target);
      setIndex(target.findIndex((f) => f.path === path));
      reset();
    },
    [notify, reset, t]
  );

  const pickFolder = useCallback(async () => {
    if (!isShell()) {
      notify("bad", t("预览模式：需要桌面外壳才能打开本地图片"));
      return;
    }
    try {
      const picked = await openDialog({ directory: true, title: t("打开文件夹") });
      if (typeof picked !== "string") return;
      const list = await invoke<ImageFile[]>("list_images", { dir: picked });
      setFiles(list);
      setIndex(list.length > 0 ? 0 : -1);
      reset();
    } catch {
      /* 取消 */
    }
  }, [notify, reset, t]);

  useEffect(() => {
    if (!isShell()) return;
    let off: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const p = e.payload;
        if (p.type === "over") setDropOver(true);
        else if (p.type === "leave") setDropOver(false);
        else if (p.type === "drop") {
          setDropOver(false);
          const first = p.paths[0];
          if (first) void openPath(first);
        }
      })
      .then((fn) => {
        off = fn;
      })
      .catch(() => undefined);
    return () => off?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const step = useCallback(
    (delta: number) => {
      if (files.length === 0) return;
      setIndex((i) => (i + delta + files.length) % files.length);
      reset();
    },
    [files.length, reset]
  );

  const zoomAt = useCallback(
    (factor: number, cx?: number, cy?: number) => {
      setScale((s) => {
        const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, s * factor));
        // 以指针为中心缩放，避免"越缩越偏"
        if (cx != null && cy != null) {
          const rect = stageRef.current?.getBoundingClientRect();
          if (rect) {
            const ox = cx - rect.left - rect.width / 2;
            const oy = cy - rect.top - rect.height / 2;
            const k = next / s;
            setTx((x) => x - ox * (k - 1));
            setTy((y) => y - oy * (k - 1));
          }
        }
        return next;
      });
    },
    []
  );

  useEffect(() => {
    if (!slideshow || files.length < 2) return;
    const timer = window.setInterval(() => step(1), 3200);
    return () => window.clearInterval(timer);
  }, [slideshow, files.length, step]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
      switch (e.key) {
        case "ArrowRight":
        case " ":
          e.preventDefault();
          step(1);
          break;
        case "ArrowLeft":
          e.preventDefault();
          step(-1);
          break;
        case "+":
        case "=":
          zoomAt(1.25);
          break;
        case "-":
          zoomAt(0.8);
          break;
        case "0":
          reset();
          break;
        case "r":
          setRotate((r) => (r + 90) % 360);
          break;
        case "i":
          setInfo((v) => !v);
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reset, step, zoomAt]);

  const winAction = useCallback(
    async (action: "minimize" | "maximize" | "close") => {
      if (!isShell()) return;
      try {
        if (action === "minimize") await invoke("win_minimize");
        else if (action === "close") await invoke("win_close");
        else await invoke("win_toggle_maximize");
      } catch (e) {
        notify("bad", t("窗口操作失败：{msg}", { msg: td(String(e)) }));
      }
    },
    [notify, t, td]
  );

  const zoomLabel = useMemo(() => `${Math.round(scale * 100)}%`, [scale]);
  const src = current && isShell() ? convertFileSrc(current.path) : "";

  return (
    <div className={`app${dropOver ? " over" : ""}`}>
      <header className="topbar">
        <div className="brand"><i />SHADOWMOON <small>PHOTO</small></div>
        <div className="now" title={current?.path}>{current?.name ?? t("把图片拖进窗口")}</div>
        <div className="spacer" data-tauri-drag-region />
        {current && (
          <>
            <button className="icon-btn" onClick={() => zoomAt(0.8)} title={t("缩小")}>−</button>
            <span className="zoom mono">{zoomLabel}</span>
            <button className="icon-btn" onClick={() => zoomAt(1.25)} title={t("放大")}>＋</button>
            <button className="icon-btn" onClick={reset} title={t("适应窗口")}>{t("适应窗口")}</button>
            <button className="icon-btn" onClick={() => setRotate((r) => (r + 90) % 360)} title={t("旋转")}>
              {t("旋转")}
            </button>
            <button className={`icon-btn${slideshow ? " on" : ""}`} onClick={() => setSlideshow((v) => !v)}>
              {slideshow ? t("停止幻灯片") : t("幻灯片")}
            </button>
          </>
        )}
        <PreferenceControls />
        <div className="win-controls">
          <button className="wc" aria-label={t("最小化")} onClick={() => void winAction("minimize")}><MinIcon /></button>
          <button className="wc" aria-label={t("最大化")} onClick={() => void winAction("maximize")}><MaxIcon /></button>
          <button className="wc close" aria-label={t("关闭")} onClick={() => void winAction("close")}><CloseIcon /></button>
        </div>
      </header>

      <div
        className="stage"
        ref={stageRef}
        onWheel={(e) => zoomAt(e.deltaY < 0 ? 1.12 : 0.89, e.clientX, e.clientY)}
        onPointerDown={(e) => {
          if (!current) return;
          drag.current = { x: e.clientX, y: e.clientY, tx, ty };
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          setTx(d.tx + (e.clientX - d.x));
          setTy(d.ty + (e.clientY - d.y));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onDoubleClick={() => {
          if (scale === 1) zoomAt(2);
          else reset();
        }}
      >
        {current && src ? (
          <img
            ref={imgRef}
            className="photo"
            src={src}
            alt={current.name}
            draggable={false}
            style={{ transform: `translate(${tx}px, ${ty}px) scale(${scale}) rotate(${rotate}deg)` }}
            onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          />
        ) : (
          <div className="stage-empty" onClick={() => void pickFolder()}>
            <div className="big-icon"><FolderOpenIcon /></div>
            <div className="dz-title">{t("把图片拖进窗口")}</div>
            <div className="dz-sub">{t("支持 JPG / PNG / WebP / GIF / BMP / AVIF")}</div>
            <button className="btn primary sm">{t("打开文件夹")}</button>
          </div>
        )}

        {current && (
          <>
            <button className="nav prev" onClick={() => step(-1)} aria-label={t("上一张")}>‹</button>
            <button className="nav next" onClick={() => step(1)} aria-label={t("下一张")}>›</button>

            <div className="counter mono">{t("第 {n} / {total} 张", { n: index + 1, total: files.length })}</div>

            {info && (
              <div className="info-card">
                <div className="info-row"><span>{t("文件名")}</span><b>{current.name}</b></div>
                <div className="info-row"><span>{t("尺寸")}</span><b className="mono">{dims.w}×{dims.h}</b></div>
                <div className="info-row"><span>{t("大小")}</span><b className="mono">{fmtSize(current.size)}</b></div>
                <div className="info-row"><span>{t("旋转 {n}°", { n: rotate })}</span><b className="mono">{zoomLabel}</b></div>
                <button
                  className="btn sm wide"
                  onClick={() => void invoke("reveal_path", { path: current.path }).catch(() => undefined)}
                >
                  {t("在资源管理器中显示")}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <footer className="filmstrip">
        {files.length === 0 && <span className="empty-line">{t("暂无图片")}</span>}
        {files.map((f, i) => (
          <button
            key={f.path}
            className={`thumb${i === index ? " on" : ""}`}
            title={f.name}
            onClick={() => {
              setIndex(i);
              reset();
            }}
          >
            {isShell() ? <img src={convertFileSrc(f.path)} alt={f.name} loading="lazy" /> : <span>{f.ext}</span>}
          </button>
        ))}
        <div className="spacer" />
        <button className="toggle" onClick={() => setInfo((v) => !v)}>{t("信息")}</button>
        <button className="toggle" onClick={() => void pickFolder()}>{t("打开文件夹")}</button>
      </footer>

      {toast && (
        <div className="toast-wrap">
          <div className={`toast${toast.kind === "bad" ? " bad" : ""}`}>
            <b>{toast.kind === "bad" ? t("失败") : t("完成")}</b>
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );
}
