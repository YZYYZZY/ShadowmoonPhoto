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
/** 适配方式：fit 完整可见 / fill 铺满裁切 / actual 原始像素 */
type FitMode = "fit" | "fill" | "actual";
type SortMode = "name" | "time";

const MIN_SCALE = 0.08;
const MAX_SCALE = 8;
const UI_KEY = "shadowmoon.photo.ui";
const LAST_DIR_KEY = "shadowmoon.photo.lastDir";
/** 胶片条只渲染可视范围附近的条目，避免上千张图时卡顿 */
const STRIP_WINDOW = 60;
const INTERVALS = [2000, 3500, 6000];

/** 浏览器预览用的示例图（内联 SVG，不联网、不占体积）。 */
function demoImage(i: number): string {
  const sizes = [
    [1600, 1000],
    [1200, 1600],
    [3000, 2000],
    [2048, 1152],
  ];
  const hues = [38, 205, 12, 268];
  const [w, h] = sizes[i % sizes.length];
  const hue = hues[i % hues.length];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${hue},38%,20%)"/>` +
    `<stop offset="1" stop-color="hsl(${hue},60%,5%)"/>` +
    `</linearGradient></defs>` +
    `<rect width="100%" height="100%" fill="url(#g)"/>` +
    `<circle cx="${w / 2}" cy="${h / 2}" r="${Math.round(h / 5)}" fill="none" stroke="rgba(200,169,106,0.35)" stroke-width="${Math.round(h / 200)}"/>` +
    `<text x="50%" y="52%" fill="rgba(255,255,255,0.5)" font-size="${Math.round(h / 14)}" font-family="sans-serif" text-anchor="middle">${w} × ${h}</text>` +
    `</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const DEMO_IMAGES: ImageFile[] = [
  { name: "山海 01.jpg", path: "demo://1", size: 4_820_000, ext: "jpg", modified: 1715162400 },
  { name: "山海 02.jpg", path: "demo://2", size: 3_260_000, ext: "jpg", modified: 1715162540 },
  { name: "雪山全景.jpg", path: "demo://3", size: 8_140_000, ext: "jpg", modified: 1715248800 },
  { name: "夜景.png", path: "demo://4", size: 5_600_000, ext: "png", modified: 1715335200 },
];

function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : ".";
}

function loadUi(): { fit: FitMode; sort: SortMode; interval: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(UI_KEY) ?? "{}") as Partial<{
      fit: FitMode;
      sort: SortMode;
      interval: number;
    }>;
    return {
      fit: raw.fit === "fill" || raw.fit === "actual" ? raw.fit : "fit",
      sort: raw.sort === "time" ? "time" : "name",
      interval: INTERVALS.includes(Number(raw.interval)) ? Number(raw.interval) : 3500,
    };
  } catch {
    return { fit: "fit", sort: "name", interval: 3500 };
  }
}

function saveUi(patch: { fit?: FitMode; sort?: SortMode; interval?: number }) {
  try {
    const cur = loadUi();
    localStorage.setItem(UI_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch {
    /* 隐私模式忽略 */
  }
}

export default function App() {
  const { t, td } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const boot = useMemo(loadUi, []);

  const [files, setFiles] = useState<ImageFile[]>(() => (isShell() ? [] : DEMO_IMAGES));
  const [index, setIndex] = useState(() => (isShell() ? -1 : 0));
  const [scale, setScale] = useState(1);
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  const [rotate, setRotate] = useState(0);
  const [dims, setDims] = useState({ w: 0, h: 0 });
  const [info, setInfo] = useState(false);
  const [slideshow, setSlideshow] = useState(false);
  const [fit, setFit] = useState<FitMode>(boot.fit);
  const [sort, setSort] = useState<SortMode>(boot.sort);
  const [interval, setIntervalMs] = useState(boot.interval);
  const [dropOver, setDropOver] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const drag = useRef<{ x: number; y: number; t0: number; t1: number } | null>(null);

  const current = index >= 0 ? files[index] : null;

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(id);
  }, [toast]);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  /** 回到当前适配方式的初始位置。 */
  const reset = useCallback(() => {
    setScale(1);
    setTx(0);
    setTy(0);
    setRotate(0);
  }, []);

  const changeFit = useCallback(
    (mode: FitMode) => {
      setFit(mode);
      saveUi({ fit: mode });
      reset();
    },
    [reset]
  );

  /** 按当前偏好排序（名称升序 / 时间新到旧）。 */
  const arrange = useCallback((list: ImageFile[], mode: SortMode): ImageFile[] => {
    const out = [...list];
    if (mode === "time") out.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
    else out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return out;
  }, []);

  const openPath = useCallback(
    async (path: string) => {
      if (!isShell()) {
        notify("bad", t("预览模式：需要桌面外壳才能打开本地图片"));
        return;
      }
      const dir = dirOf(path);
      const list = await invoke<ImageFile[]>("list_images", { dir }).catch(() => []);
      const target = list.some((f) => f.path === path)
        ? arrange(list, sort)
        : arrange(
            [{ name: path.split(/[\\/]/).pop() ?? path, path, size: 0, ext: "", modified: 0 }, ...list],
            sort
          );
      setFiles(target);
      setIndex(Math.max(0, target.findIndex((f) => f.path === path)));
      try {
        localStorage.setItem(LAST_DIR_KEY, dir);
      } catch {
        /* 忽略 */
      }
      reset();
    },
    [arrange, notify, reset, sort, t]
  );

  const loadDir = useCallback(
    async (dir: string, mode: SortMode) => {
      const list = await invoke<ImageFile[]>("list_images", { dir }).catch(() => []);
      const sorted = arrange(list, mode);
      setFiles(sorted);
      setIndex(sorted.length > 0 ? 0 : -1);
      try {
        localStorage.setItem(LAST_DIR_KEY, dir);
      } catch {
        /* 忽略 */
      }
      reset();
    },
    [arrange, reset]
  );

  const pickFolder = useCallback(async () => {
    if (!isShell()) {
      notify("bad", t("预览模式：需要桌面外壳才能打开本地图片"));
      return;
    }
    try {
      const picked = await openDialog({ directory: true, title: t("打开文件夹") });
      if (typeof picked !== "string") return;
      await loadDir(picked, sort);
    } catch {
      /* 取消 */
    }
  }, [loadDir, notify, sort, t]);

  /* 启动时回到上次的目录，省得每次重新选 */
  useEffect(() => {
    if (!isShell()) return;
    let last = "";
    try {
      last = localStorage.getItem(LAST_DIR_KEY) ?? "";
    } catch {
      return;
    }
    if (last) void loadDir(last, boot.sort);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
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
  }, []);

  /** 换排序时保持当前这张仍被选中，不跳回第一张。 */
  const changeSort = useCallback(
    (mode: SortMode) => {
      setSort(mode);
      saveUi({ sort: mode });
      const sorted = arrange(files, mode);
      const cur = index >= 0 ? files[index] : null;
      setFiles(sorted);
      if (cur) {
        const j = sorted.findIndex((f) => f.path === cur.path);
        setIndex(j >= 0 ? j : 0);
      }
    },
    [arrange, files, index]
  );

  useEffect(() => {
    if (!slideshow || files.length < 2) return;
    const timer = window.setInterval(() => step(1), interval);
    return () => window.clearInterval(timer);
  }, [slideshow, files.length, interval, step]);

  const cycleInterval = useCallback(() => {
    const next = INTERVALS[(INTERVALS.indexOf(interval) + 1) % INTERVALS.length];
    setIntervalMs(next);
    saveUi({ interval: next });
  }, [interval]);

  const copyPath = useCallback(async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(current.path);
      notify("ok", t("已复制路径"));
    } catch {
      notify("bad", t("复制失败"));
    }
  }, [current, notify, t]);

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
        case "f":
          changeFit("fit");
          break;
        case "g":
          changeFit("fill");
          break;
        case "1":
          changeFit("actual");
          break;
        case "s":
          setSlideshow((v) => !v);
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changeFit, reset, step, zoomAt]);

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
  const src = current ? (isShell() ? convertFileSrc(current.path) : demoImage(index)) : "";

  /* 胶片条可视窗口：只渲染 index 附近一段，大目录也不卡 */
  const stripRange = useMemo(() => {
    if (files.length <= STRIP_WINDOW * 2) return [0, files.length] as const;
    const lo = Math.max(0, index - STRIP_WINDOW);
    const hi = Math.min(files.length, index + STRIP_WINDOW);
    return [lo, hi] as const;
  }, [files.length, index]);

  return (
    <div className={`app${dropOver ? " over" : ""}`}>
      <header className="topbar"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const el = e.target as HTMLElement;
          if (el.closest("button, input, a, select, .pref-group")) return;
          void import("@tauri-apps/api/core")
            .then(({ invoke }) => invoke("win_start_drag"))
            .catch(() => {});
        }}
        >
        <div className="brand"><i />SHADOWMOON <small>PHOTO</small></div>
        <div className="now" title={current?.path}>{current?.name ?? t("把图片拖进窗口")}</div>
        <div className="spacer" data-tauri-drag-region />
        {current && (
          <>
            <div className="seg" role="group" aria-label={t("适配方式")}>
              <button className={fit === "fit" ? "on" : ""} onClick={() => changeFit("fit")} title={t("适应窗口")}>
                {t("适应")}
              </button>
              <button className={fit === "fill" ? "on" : ""} onClick={() => changeFit("fill")} title={t("填充")}>
                {t("填充")}
              </button>
              <button className={fit === "actual" ? "on" : ""} onClick={() => changeFit("actual")} title={t("原始大小")}>
                1:1
              </button>
            </div>
            <button className="icon-btn" onClick={() => zoomAt(0.8)} title={t("缩小")}>−</button>
            <span className="zoom mono">{zoomLabel}</span>
            <button className="icon-btn" onClick={() => zoomAt(1.25)} title={t("放大")}>＋</button>
            <button className="icon-btn" onClick={() => setRotate((r) => (r + 90) % 360)} title={t("旋转")}>
              {t("旋转")}
            </button>
            <button className={`icon-btn${slideshow ? " on" : ""}`} onClick={() => setSlideshow((v) => !v)}>
              {slideshow ? t("停止幻灯片") : t("幻灯片")}
            </button>
            {slideshow && (
              <button className="icon-btn mono" onClick={cycleInterval} title={t("幻灯片间隔")}>
                {interval / 1000}s
              </button>
            )}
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
          drag.current = { x: e.clientX, y: e.clientY, t0: tx, t1: ty };
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          setTx(d.t0 + (e.clientX - d.x));
          setTy(d.t1 + (e.clientY - d.y));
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
            className={`photo ${fit}`}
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
                <div className="info-actions">
                  <button className="btn sm" onClick={() => void copyPath()}>{t("复制路径")}</button>
                  <button
                    className="btn sm"
                    onClick={() => void invoke("reveal_path", { path: current.path }).catch(() => undefined)}
                  >
                    {t("在资源管理器中显示")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <footer className="filmstrip">
        {files.length === 0 && <span className="empty-line">{t("暂无图片")}</span>}
        {stripRange[0] > 0 && <span className="strip-more mono">+{stripRange[0]}</span>}
        {files.slice(stripRange[0], stripRange[1]).map((f, i) => {
          const real = stripRange[0] + i;
          return (
            <button
              key={f.path}
              className={`thumb${real === index ? " on" : ""}`}
              title={f.name}
              onClick={() => {
                setIndex(real);
                reset();
              }}
            >
              {isShell() ? <img src={convertFileSrc(f.path)} alt={f.name} loading="lazy" /> : <img src={demoImage(real)} alt={f.name} />}
            </button>
          );
        })}
        {stripRange[1] < files.length && (
          <span className="strip-more mono">+{files.length - stripRange[1]}</span>
        )}
        <div className="spacer" />
        <div className="seg" role="group" aria-label={t("排序")}>
          <button className={sort === "name" ? "on" : ""} onClick={() => changeSort("name")}>{t("名称")}</button>
          <button className={sort === "time" ? "on" : ""} onClick={() => changeSort("time")}>{t("时间")}</button>
        </div>
        <button className={`toggle${info ? " on" : ""}`} onClick={() => setInfo((v) => !v)}>{t("信息")}</button>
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
