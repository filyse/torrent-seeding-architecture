import "./style.css";
import {
  fileIsComplete,
  loadDownloadFeatures,
  startFileDownload,
  startTorrentDownload,
  type DownloadFeatures,
} from "./fileDownload";
import {
  applyUploadLimits,
  fileUploadInboundByEngine,
  fileUploadInboundTotal,
  loadUploadFeatures,
  openFileUploadDialog,
  openUploadQueueDialog,
  subscribeFileUploadRates,
  uploadFeatureEnabled,
  type FileUploadDeps,
} from "./fileUpload";
import {
  HISTORY_PERIODS,
  avgUnit,
  bindFarmHover,
  farmCellFills,
  morphFarmCells,
  bindMiniHover,
  bucketRangeLabel,
  bucketSampled,
  periodPhrase,
  previousPhrase,
  renderFarmChart,
  renderMiniChart,
  wanName,
  type HistoryPeriod,
  type UploadedHistory,
} from "./uploadChart";
import { alignCellStage, growCells, watchCellBox } from "./cellChart";
import { creatorBrowseRow, fillCreatorCrumbs } from "./dirBrowser";
import { intakeDrop, intakeFoot, intakeHead, intakeSegment, type ElFn, type IconFn } from "./intake";
import {
  CHIP_TICK_SEL,
  holdTicks,
  lockTickMinWidth,
  releaseTicks,
  tickNumber,
  unlockTickMinWidth,
  type TickFmt,
} from "./countTick";
import { loginStreams } from "./loginBg";
import { animate } from "motion";
import {
  applyPopProgress,
  closePopPanel,
  EASE_OUT_QUINT,
  INDICATOR_SPRING,
  morphBox,
  openAnchorPanel,
  openPopPanel,
  playFold,
  playPop,
  POP_SPRING,
  presentModal,
  reducedMotion,
  staggerIn,
  type MotionCtrl,
} from "./motionPop";
import {
  formatReleaseCount,
  formatSeason,
  groupReleasesBySeason,
  parseReleaseName,
} from "./searchTitle";
import { refreshSmoothScroll, scrollToTop, startSmoothScroll } from "./smoothScroll";
import { WEB_VERSION } from "./version";
import { onWsUnavailable, wsAvailable, wsSubscribe } from "./ws";

const API = "/api/v1";

/** Интервал опроса: активная загрузка / есть торренты / пусто */
const POLL_MS = { active: 2_000, idle: 6_000, empty: 30_000 } as const;

type TorrentOut = {
  id: number;
  info_hash: string | null;
  magnet_uri: string | null;
  display_name: string;
  save_path: string;
  engine_id: string;
  label: string;
  status: string;
  created_at: string;
  runtime?: RuntimeOut | null;
  // false — движок раздачи не отвечает: показываем «Движок недоступен».
  engine_online?: boolean;
};

// Посессионная статистика одного движка — то, из чего складывается агрегат.
// Скорости libtorrent отдаёт в БАЙТАХ/с (payload, без протокольного оверхеда).
type EngineSessionStats = {
  disk_free?: number | null;
  error?: boolean;
  /** API 1.26.16: движок не ответил вовремя, это его последний удачный ответ. */
  stale?: boolean;
  stale_age?: number;
  torrents?: number;
  torrents_active?: number;
  download_rate?: number;
  upload_rate?: number;
  total_uploaded?: number;
  total_downloaded?: number;
  upload_limit?: number;
  peers?: number;
  seeds?: number;
  leechers?: number;
  disk_kind?: string;
  creator_upload_hold?: boolean;
  creator_upload_hold_bps?: number;
};

type SessionStats = {
  torrents: number;
  torrents_active: number;
  download_rate: number;
  upload_rate: number;
  total_uploaded: number;
  total_downloaded: number;
  engines_ok?: number;
  engines_total?: number;
  engines_stale?: number;
  // Разрез агрегата по движкам — бэкенд кладёт его в тот же ответ (см. aggregate_session_stats),
  // поэтому экран «Сеть» получает живые скорости из общего потока, без своего опроса движков.
  by_engine?: Record<string, EngineSessionStats>;
  // Общий объём контента раздач (байты). Берётся из facets (не из live-сессии),
  // проставляется на клиенте — см. applySessionStats.
  total_size?: number | null;
};

type WanLinkOut = {
  id: string;
  name: string;
  router: string;
  wan_ip: string;
  /** Ёмкость аплинка в БИТАХ/с (скорости движков — в байтах/с). */
  capacity_bps: number;
  engines: string[];
};

type NetworkLinksOut = { links: WanLinkOut[]; unassigned: string[] };

type BatchUploadItem = {
  filename: string;
  ok: boolean;
  id?: number | null;
  display_name?: string | null;
  error?: string | null;
  duplicate?: boolean;
  engine_id?: string | null;
};

type BatchUploadResult = {
  total: number;
  ok: number;
  failed: number;
  items: BatchUploadItem[];
};

type EngineOut = {
  id: string;
  url: string;
  storage_prefix: string;
  listen_port: number | null;
  disk_total?: number | null;
  disk_free?: number | null;
  online?: boolean;
  download_limit?: number | null;
  upload_limit?: number | null;
};

type CreatorBrowseItem = { name: string; path: string; is_dir: boolean; size: number; modified: number };
type CreatorTaskOut = {
  engine_id: string;
  id: number;
  source_path: string;
  save_path: string;
  status: string;
  progress: number;
  message: string;
  error: string | null;
  name: string;
  file_count: number;
  created_at: number;
  updated_at: number;
  has_torrent: boolean;
  upload_hold?: boolean;
};
type CreateMode = "seed" | "download";

type EngineRegistryItem = {
  id: string;
  url: string;
  storage_prefix: string;
  media_path?: string | null;
  listen_port: number | null;
  enabled: boolean;
  last_seen: string | null;
  age_seconds: number | null;
  stale: boolean;
  in_pool: boolean;
  source: string;
};

type ComponentItem = {
  service: string;
  container: string;
  state: string | null;
  status: string | null;
};

type ComponentsOut = {
  available: boolean;
  reason?: string;
  components?: ComponentItem[];
};

type ConnectivityOut = {
  id: string;
  url: string;
  tls: boolean;
  reachable: boolean;
  api_latency_ms: number | null;
  bt_listening?: boolean;
  bt_reachable_hint?: boolean | null;
  bt_port?: number | null;
  error?: string | null;
};

type EngineInfoOut = {
  id: string;
  registry: {
    url: string;
    advertise_host: string;
    tls: boolean;
    storage_prefix: string;
    media_path?: string | null;
    listen_port: number | null;
    enabled: boolean;
    in_pool: boolean;
    source: string;
    last_seen: string | null;
    age_seconds: number | null;
    stale: boolean;
  };
  connectivity: {
    reachable: boolean;
    api_latency_ms: number | null;
    bt_listening?: boolean;
    bt_reachable_hint?: boolean | null;
    bt_port?: number | null;
    bt?: { dht_nodes?: number | null; peers?: number | null } | null;
    error?: string;
  } | null;
  session: {
    torrents?: number;
    torrents_active?: number;
    download_rate?: number;
    upload_rate?: number;
    total_uploaded?: number;
    total_downloaded?: number;
    peers?: number;
    seeds?: number;
    leechers?: number;
  } | null;
  sysinfo: {
    hostname?: string;
    backend?: string | null;
    os?: string;
    python?: string;
    libtorrent?: string | null;
    version?: string | null;
    built_at?: string | null;
    uptime_seconds?: number;
    data_root?: string;
    storage_path?: string | null;
    local_ip?: string | null;
    wan_ip?: string | null;
    advertise_url?: string;
    listen_interfaces?: string;
    cpu_count?: number | null;
    cpu_pct?: number | null;
    load1?: number | null;
    load5?: number | null;
    load15?: number | null;
    mem_total?: number | null;
    mem_available?: number | null;
    proc_rss?: number | null;
    disk_total?: number | null;
    disk_free?: number | null;
  } | null;
  errors?: Record<string, string>;
};

type RuntimeOut = {
  db_id: number;
  magnet_uri: string | null;
  save_path: string;
  runtime_status: string;
  info_hash: string | null;
  progress: number | null;
  lt_state: string | null;
  download_rate: number | null;
  upload_rate: number | null;
  total_uploaded: number | null;
  peers: number | null;
  name?: string | null;
  size?: number | null;
  downloaded?: number | null;
  num_seeds?: number | null;
  num_leechers?: number | null;
  ratio?: number | null;
  eta?: number | null;
  added_time?: number | null;
  download_limit?: number | null;
  upload_limit?: number | null;
  private?: boolean | null;
  check_rate?: number | null;
};

type TorrentFileOut = {
  index: number;
  path: string;
  size: number;
  downloaded: number;
  progress: number;
  priority: number;
};

type TorrentTrackerOut = {
  url: string;
  tier: number;
  message: string;
  verified: boolean;
  num_peers: number;
};

type TorrentPeerOut = {
  endpoint: string;
  client: string | null;
  progress: number | null;
  download_rate: number | null;
  upload_rate: number | null;
  flags: string | null;
  source: string | null;
};

type HealthStatus = "ok" | "warn" | "down";
type HealthComponent = {
  id: string;
  name: string;
  kind: "core" | "engine";
  status: HealthStatus;
  detail?: string | null;
  latency_ms?: number | null;
  engine_id?: string | null;
  url?: string | null;
  tls?: boolean;
  version?: string | null;
  built_at?: string | null;
  meta?: Record<string, unknown> | null;
};
type HealthFull = {
  status: HealthStatus | "degraded";
  generated_at: string;
  summary: { engines_ok: number; engines_total: number };
  components: HealthComponent[];
};

type TorrentDetailOut = TorrentOut & { runtime: RuntimeOut | null; peer_list?: TorrentPeerOut[] };
type TorrentPageOut = { items: TorrentOut[]; total: number; limit: number; offset: number };
type UpdateMatchItem = { filename: string; candidates: TorrentOut[] };
type UpdateMatchResult = { items: UpdateMatchItem[] };
type NetworkSide = "up" | "down" | "uploaded" | "history";
type FarmSide = "torrents" | "size";
type Route =
  | { view: "list" }
  | { view: "detail"; id: number }
  | { view: "settings" }
  | { view: "cabinet" }
  | { view: "network"; side: NetworkSide }
  | { view: "farm"; side: FarmSide };
type DeleteTorrentChoice = "cancel" | "torrent_only" | "torrent_and_files";

let networkPollTimer: ReturnType<typeof setTimeout> | null = null;
let settingsCatalogTimer: ReturnType<typeof setTimeout> | null = null;
let networkStatsUnsub: (() => void) | null = null;
let networkFileRatesUnsub: (() => void) | null = null;
let listFileRatesUnsub: (() => void) | null = null;
let listPollTimer: ReturnType<typeof setTimeout> | null = null;
let listStream: EventSource | null = null;
let listStatsUnsub: (() => void) | null = null;
let listUnavailOff: (() => void) | null = null;
let detailPollTimer: ReturnType<typeof setTimeout> | null = null;
let settingsHealthTimer: ReturnType<typeof setTimeout> | null = null;
let settingsEnginesUnsub: (() => void) | null = null;
let listAbort: AbortController | null = null;
let detailAbort: AbortController | null = null;
let detailWsOff: (() => void) | null = null;
let listLoadGeneration = 0;
let lastListItems: TorrentOut[] = [];
const PAGE_SIZES = [25, 50, 100, 250] as const;

/** Сохранённый размер страницы не из списка (старые 20/200 и т.п.) — ближайший допустимый. */
function nearestPageSize(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 50;
  let best: number = PAGE_SIZES[0];
  for (const n of PAGE_SIZES) if (Math.abs(n - v) < Math.abs(best - v)) best = n;
  return best;
}
let listPage = 0;
let listPageSize: number = ((): number => {
  const raw = lsGet("ui.pageSize");
  if (!raw) return 50;
  const v = nearestPageSize(parseInt(raw, 10));
  if (String(v) !== raw) lsSet("ui.pageSize", String(v));
  return v;
})();
let listTotal = 0;
let pagerHost: HTMLElement | null = null;
let listReload: (() => void) | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let selectedIds = new Set<number>();
let selectionChanged: (() => void) | null = null;

type Role = "viewer" | "operator" | "admin";
type MeOut = {
  name: string;
  role: Role;
  source: string;
  avatar?: string;
  last_login_at?: string | null;
  expires_at?: string | null;
  catalog_key_set?: boolean;
  catalog_key_hint?: string;
};
type SessionOut = {
  id: number;
  created_at: string | null;
  last_used_at: string | null;
  expires_at: string | null;
  current: boolean;
};
let currentRole: Role | null = null;
let currentMe: MeOut | null = null;

type SettingsTab = "info" | "users" | "limits" | "maint" | "logs";
const SETTINGS_TABS: readonly SettingsTab[] = ["info", "users", "limits", "maint", "logs"];
const SETTINGS_TAB_KEY = "seedingSettingsTab";

function readActiveSettingsTab(): SettingsTab {
  try {
    const v = localStorage.getItem(SETTINGS_TAB_KEY);
    if (v && (SETTINGS_TABS as readonly string[]).includes(v)) return v as SettingsTab;
  } catch {
    /* ignore */
  }
  return "info";
}

let activeSettingsTab: SettingsTab = readActiveSettingsTab();

function canWrite(): boolean {
  return currentRole === "operator" || currentRole === "admin";
}
function isAdmin(): boolean {
  return currentRole === "admin";
}

const API_KEY_NAME = "seedingApiKey";
const REMEMBER_LOGIN_KEY = "ui.rememberLogin";

function ssGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function ssSet(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}
function storageDel(store: "local" | "session", key: string): void {
  try {
    (store === "local" ? localStorage : sessionStorage).removeItem(key);
  } catch {
    /* ignore */
  }
}

function rememberLogin(): boolean {
  return lsGet(REMEMBER_LOGIN_KEY) !== "0";
}
function setRememberLogin(on: boolean): void {
  lsSet(REMEMBER_LOGIN_KEY, on ? "1" : "0");
}

function getApiKey(): string {
  return lsGet(API_KEY_NAME) || ssGet(API_KEY_NAME) || "";
}
function setApiKey(key: string): void {
  if (!key) {
    storageDel("local", API_KEY_NAME);
    storageDel("session", API_KEY_NAME);
    return;
  }
  if (rememberLogin()) {
    lsSet(API_KEY_NAME, key);
    storageDel("session", API_KEY_NAME);
  } else {
    ssSet(API_KEY_NAME, key);
    storageDel("local", API_KEY_NAME);
  }
}

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore (private mode / quota) */
  }
}

const SEARCH_HISTORY_MAX = 12;
type SearchHistoryItem = {
  q: string;
  torrentId?: number;
  name?: string;
  engine?: string;
  status?: string;
  label?: string;
  at: number;
};
function searchAccountKey(): string {
  const name = currentMe?.name?.trim();
  return name || "anon";
}
function readSearchHistory(): SearchHistoryItem[] {
  try {
    const raw = lsGet(`ui.searchHistory.${searchAccountKey()}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is SearchHistoryItem => {
        if (!x || typeof x !== "object") return false;
        const it = x as SearchHistoryItem;
        return typeof it.q === "string";
      })
      .slice(0, SEARCH_HISTORY_MAX);
  } catch {
    return [];
  }
}
function rememberSearch(entry: Omit<SearchHistoryItem, "at">): void {
  const q = entry.q.trim();
  if (!q && entry.torrentId == null) return;
  const prev = readSearchHistory();
  const next = prev.filter((x) => {
    if (entry.torrentId != null) return x.torrentId !== entry.torrentId;
    return !(x.q === q && x.torrentId == null);
  });
  next.unshift({ ...entry, q: q || entry.name || "", at: Date.now() });
  lsSet(`ui.searchHistory.${searchAccountKey()}`, JSON.stringify(next.slice(0, SEARCH_HISTORY_MAX)));
}
function forgetSearch(entry: { q?: string; torrentId?: number }): void {
  const next = readSearchHistory().filter((x) => {
    if (entry.torrentId != null) return x.torrentId !== entry.torrentId;
    return !(x.q === entry.q && x.torrentId == null);
  });
  lsSet(`ui.searchHistory.${searchAccountKey()}`, JSON.stringify(next));
}
function clearSearchHistory(): void {
  try {
    localStorage.removeItem(`ui.searchHistory.${searchAccountKey()}`);
  } catch {
    /* ignore */
  }
}

const SORT_VALUES = [
  "added",
  "name",
  "up",
  "down",
  "peers",
  "seeds",
  "uploaded",
  "ratio",
  "size",
  "progress",
  "engine",
  "label",
  "status",
] as const;
type ListSort = (typeof SORT_VALUES)[number];
const STATE_VALUES = [
  "", "active", "peers", "idle", "incomplete", "migrating", "error", "engine_offline",
] as const;
type ListState = (typeof STATE_VALUES)[number];
type ListDensity = "comfortable" | "compact" | "mini";
type ListView = "cards" | "table";
type ViewPreset = "grid" | "list" | "mini" | "table";
type ThemeMode = "auto" | "light" | "dark";

function lsOrOpen(key: string, openKey: string): string {
  const stored = lsGet(key);
  if (stored !== null) return stored;
  return lsGet(openKey) ?? "";
}
function getOpenLabel(): string {
  return lsGet("ui.openLabel") ?? "";
}
function getOpenEngine(): string {
  return lsGet("ui.openEngine") ?? "";
}
function applyOpenListPrefs(): void {
  listLabelFilter = getOpenLabel();
  listEngineFilter = getOpenEngine();
  lsSet("ui.label", listLabelFilter);
  lsSet("ui.engine", listEngineFilter);
}

let listSearch = lsGet("ui.search") ?? "";
let onSearchOverlayEsc: ((ev: KeyboardEvent) => void) | null = null;

function releaseSearchOverlay(): void {
  document.querySelectorAll(".search-palette").forEach((n) => n.remove());
  document.querySelectorAll(".search-dock.is-open").forEach((n) => n.classList.remove("is-open"));
  if (onSearchOverlayEsc) {
    document.removeEventListener("keydown", onSearchOverlayEsc);
    onSearchOverlayEsc = null;
  }
}
let listStatusFilter = ((): string => {
  const v = lsGet("ui.status") ?? "";
  // Старые два пункта очереди теперь один фильтр.
  if (v === "check_queued" || v === "migrate_queued") {
    lsSet("ui.status", "disk_queued");
    return "disk_queued";
  }
  return v;
})();
let listLabelFilter = lsOrOpen("ui.label", "ui.openLabel");
let listEngineFilter = lsOrOpen("ui.engine", "ui.openEngine");
let listState: ListState = ((): ListState => {
  const v = lsGet("ui.state") ?? "";
  return (STATE_VALUES as readonly string[]).includes(v) ? (v as ListState) : "";
})();
let listSort: ListSort = ((): ListSort => {
  const v = lsGet("ui.sort") ?? "";
  return (SORT_VALUES as readonly string[]).includes(v) ? (v as ListSort) : "name";
})();
let listDensity: ListDensity = ((): ListDensity => {
  const v = lsGet("ui.density") ?? "";
  if (v === "compact" || v === "mini") return v;
  return "comfortable";
})();
let listView: ListView = lsGet("ui.view") === "table" ? "table" : "cards";

function getThemeMode(): ThemeMode {
  const v = lsGet("ui.theme");
  return v === "light" || v === "dark" ? v : "auto";
}
function applyTheme(mode: ThemeMode): void {
  const root = document.documentElement;
  if (mode === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
  lsSet("ui.theme", mode);
}

function getHistoryPeriod(): HistoryPeriod {
  const v = lsGet("ui.historyPeriod");
  return v === "day" || v === "month" ? v : "week";
}

function setHistoryPeriod(period: HistoryPeriod): void {
  lsSet("ui.historyPeriod", period);
}

function currentViewPreset(): ViewPreset {
  if (listView === "table") return "table";
  if (listDensity === "compact") return "grid";
  if (listDensity === "mini") return "mini";
  return "list";
}

function applyViewPreset(preset: ViewPreset): void {
  if (preset === "table") listView = "table";
  else {
    listView = "cards";
    listDensity = preset === "grid" ? "compact" : preset === "mini" ? "mini" : "comfortable";
    lsSet("ui.density", listDensity);
  }
  lsSet("ui.view", listView);
}

function loginSourceLabel(source: string | undefined): string {
  if (source === "session") return "по паролю";
  if (source === "db") return "по ключу";
  if (source === "env") return "служебный ключ";
  if (source === "anonymous") return "без входа";
  return source || "—";
}

function fmtCabinetWhen(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type DetailSpoilerKey = "files" | "trackers" | "peers" | "meta";
const detailSpoilerOpenById = new Map<number, Record<DetailSpoilerKey, boolean>>();

function getDetailSpoilerState(torrentId: number): Record<DetailSpoilerKey, boolean> {
  return (
    detailSpoilerOpenById.get(torrentId) ?? { files: false, trackers: false, peers: false, meta: false }
  );
}

function saveDetailSpoilerStateFromDom(container: HTMLElement, torrentId: number): void {
  const cur = getDetailSpoilerState(torrentId);
  const read = (key: DetailSpoilerKey) =>
    (container.querySelector(`details[data-spoiler="${key}"]`) as HTMLDetailsElement | null)?.open ??
    cur[key];
  detailSpoilerOpenById.set(torrentId, {
    files: read("files"),
    trackers: read("trackers"),
    peers: read("peers"),
    meta: read("meta"),
  });
}

function applyDetailSpoilerState(el: HTMLDetailsElement, torrentId: number, key: DetailSpoilerKey): void {
  el.dataset.spoiler = key;
  const state = getDetailSpoilerState(torrentId);
  el.open = state[key];
  el.addEventListener("toggle", () => {
    const next = { ...getDetailSpoilerState(torrentId) };
    next[key] = el.open;
    detailSpoilerOpenById.set(torrentId, next);
  });
}

type ListHostRefs = {
  listEl: HTMLElement;
  countEl: HTMLElement;
  metaEl: HTMLElement;
  scheduleNext: (items: TorrentOut[], opts?: { fast?: boolean }) => void;
};

function stopListPoll(): void {
  if (listPollTimer !== null) {
    clearTimeout(listPollTimer);
    listPollTimer = null;
  }
}

function upsertTorrentInList(torrent: TorrentOut): TorrentOut[] {
  const idx = lastListItems.findIndex((t) => t.id === torrent.id);
  if (idx >= 0) {
    const next = [...lastListItems];
    next[idx] = torrent;
    lastListItems = next;
  } else {
    lastListItems = [torrent, ...lastListItems];
  }
  return lastListItems;
}

function stopListStream(): void {
  if (listStream !== null) {
    listStream.close();
    listStream = null;
  }
  if (listStatsUnsub !== null) {
    listStatsUnsub();
    listStatsUnsub = null;
  }
  if (listUnavailOff !== null) {
    listUnavailOff();
    listUnavailOff = null;
  }
}

/** Рисует график «Истории» по реальной ширине контейнера (CSS px) и DPR и
 *  сдвигает сцену на дробную долю физического пикселя, чтобы края клеток
 *  легли на пиксельную сетку экрана. */
function mountFarmChart(box: HTMLElement, hist: UploadedHistory): SVGSVGElement {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.floor(box.clientWidth || 680);
  const svg = renderFarmChart(hist, w, dpr);
  box.replaceChildren(svg);
  alignCellStage(svg);
  return svg;
}


let farmResizeObs: ResizeObserver | null = null;
function watchFarmResize(box: HTMLElement, redraw: () => void): void {
  if (typeof ResizeObserver !== "function") return;
  farmResizeObs?.disconnect();
  let lastW = box.clientWidth;
  let lastDpr = window.devicePixelRatio;
  let raf = 0;
  farmResizeObs = new ResizeObserver(() => {
    const w = box.clientWidth;
    if (Math.abs(w - lastW) < 1 && window.devicePixelRatio === lastDpr) return;
    lastW = w;
    lastDpr = window.devicePixelRatio;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(redraw);
  });
  farmResizeObs.observe(box);
}

/** «Квадратики» заполняются снизу вверх во всех колонках одновременно, 0.95 с
 *  (easeOutQuint, без отскока): анимируется один общий clipPath, клетки не
 *  искажаются. Один rAF на весь график. */
let farmGrowStop: (() => void) | null = null;

function cancelFarmGrow(): void {
  farmGrowStop?.();
  farmGrowStop = null;
}

function growFarmBars(svg: SVGSVGElement): void {
  cancelFarmGrow();
  farmGrowStop = growCells(svg);
}

/* «История»: живое обновление. Сэмплы пишутся раз в 15 минут, сервер держит
   rollup 45 с — опрос раз в 30 с почти всегда попадает в его кэш. В скрытой
   вкладке опрос стоит; при возврате — сразу свежий запрос. Таймер — общий
   networkPollTimer, его гасит clearViewPolls() при уходе с экрана. */
const HISTORY_LIVE_MS = 30_000;
let historyLiveRefresh: (() => Promise<void>) | null = null;
let historyLiveBound = false;

function scheduleHistoryLive(): void {
  if (networkPollTimer !== null) clearTimeout(networkPollTimer);
  networkPollTimer = null;
  if (!historyLiveRefresh || document.hidden) return;
  networkPollTimer = setTimeout(() => {
    networkPollTimer = null;
    const r = parseRoute();
    if (r.view !== "network" || r.side !== "history" || !historyLiveRefresh) {
      historyLiveRefresh = null;
      return;
    }
    void historyLiveRefresh().finally(scheduleHistoryLive);
  }, HISTORY_LIVE_MS);
}

function startHistoryLive(refresh: () => Promise<void>): void {
  historyLiveRefresh = refresh;
  if (!historyLiveBound) {
    historyLiveBound = true;
    document.addEventListener("visibilitychange", () => {
      const r = parseRoute();
      if (!historyLiveRefresh || r.view !== "network" || r.side !== "history") return;
      if (document.hidden) {
        if (networkPollTimer !== null) clearTimeout(networkPollTimer);
        networkPollTimer = null;
      } else {
        void historyLiveRefresh().finally(scheduleHistoryLive);
      }
    });
  }
  scheduleHistoryLive();
}

function clearViewPolls(): void {
  historyLiveRefresh = null;
  cancelFarmGrow();
  farmResizeObs?.disconnect();
  farmResizeObs = null;
  stopListStream();
  if (listPollTimer !== null) {
    clearTimeout(listPollTimer);
    listPollTimer = null;
  }
  if (detailPollTimer !== null) {
    clearTimeout(detailPollTimer);
    detailPollTimer = null;
  }
  if (settingsHealthTimer !== null) {
    clearTimeout(settingsHealthTimer);
    settingsHealthTimer = null;
  }
  if (networkPollTimer !== null) {
    clearTimeout(networkPollTimer);
    networkPollTimer = null;
  }
  if (settingsCatalogTimer !== null) clearTimeout(settingsCatalogTimer);
  settingsCatalogTimer = null;
  networkStatsUnsub?.();
  networkStatsUnsub = null;
  networkFileRatesUnsub?.();
  networkFileRatesUnsub = null;
  listFileRatesUnsub?.();
  listFileRatesUnsub = null;
  settingsEnginesUnsub?.();
  settingsEnginesUnsub = null;
  listAbort?.abort();
  listAbort = null;
  detailAbort?.abort();
  detailAbort = null;
  detailWsOff?.();
  detailWsOff = null;
}

function apiHeaders(json = true): HeadersInit {
  const h: Record<string, string> = {};
  if (json) h["Content-Type"] = "application/json";
  const key = getApiKey();
  if (key) h["X-API-Key"] = key;
  return h;
}

async function throwIfNotOk(res: Response): Promise<void> {
  if (!res.ok) {
    if (res.status === 401) {
      if (!document.querySelector(".login-overlay")) showLoginDialog();
      throw new Error("Нужен API-ключ");
    }
    if (res.status === 403) {
      throw new Error("Доступ запрещён");
    }
    if (res.status === 503) {
      let msg = "Идёт обслуживание, подождите…";
      try {
        const b = JSON.parse(await res.text()) as { error?: { message?: string } };
        if (b.error?.message) msg = b.error.message;
      } catch {
        /* ignore */
      }
      throw new Error(msg);
    }
    const text = await res.text();
    let detail = text || res.statusText;
    try {
      const body = JSON.parse(text) as { detail?: unknown; error?: { message?: string } };
      if (body.error?.message !== undefined) detail = String(body.error.message);
      else if (body.detail !== undefined) detail = JSON.stringify(body.detail);
    } catch {
      /* text */
    }
    throw new Error(detail);
  }
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...apiHeaders(), ...init?.headers },
  });
  await throwIfNotOk(res);
  return res.json() as Promise<T>;
}

const LINKS_TTL_MS = 60_000;
const HISTORY_TTL_MS = 45_000;
let linksMemo: { at: number; data: NetworkLinksOut } | null = null;
let linksInflight: Promise<NetworkLinksOut> | null = null;
const historyMemo = new Map<string, { at: number; data: UploadedHistory }>();
const historyInflight = new Map<string, Promise<UploadedHistory>>();

function historyCacheKey(period: HistoryPeriod, metric: "uploaded" | "downloaded"): string {
  return `${period}|${metric}`;
}

function peekNetworkLinks(): NetworkLinksOut | null {
  if (linksMemo && Date.now() - linksMemo.at < LINKS_TTL_MS) return linksMemo.data;
  return null;
}

function peekUploadedHistory(
  period: HistoryPeriod,
  metric: "uploaded" | "downloaded",
): UploadedHistory | null {
  const hit = historyMemo.get(historyCacheKey(period, metric));
  if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.data;
  return null;
}

async function loadNetworkLinks(): Promise<NetworkLinksOut> {
  const hit = peekNetworkLinks();
  if (hit) return hit;
  if (linksInflight) return linksInflight;
  linksInflight = fetchJson<NetworkLinksOut>("/network/links")
    .then((data) => {
      linksMemo = { at: Date.now(), data };
      return data;
    })
    .finally(() => {
      linksInflight = null;
    });
  return linksInflight;
}

async function loadUploadedHistory(
  period: HistoryPeriod,
  metric: "uploaded" | "downloaded",
): Promise<UploadedHistory> {
  const hit = peekUploadedHistory(period, metric);
  if (hit) return hit;
  const key = historyCacheKey(period, metric);
  const pending = historyInflight.get(key);
  if (pending) return pending;
  const req = fetchJson<UploadedHistory>(`/network/uploaded-history?period=${period}&metric=${metric}`)
    .then((data) => {
      historyMemo.set(key, { at: Date.now(), data });
      return data;
    })
    .finally(() => {
      historyInflight.delete(key);
    });
  historyInflight.set(key, req);
  return req;
}

function prefetchOverviewData(side?: FarmSide | NetworkSide): void {
  void loadNetworkLinks().catch(() => undefined);
  const period = getHistoryPeriod();
  const metric = side === "down" ? "downloaded" : "uploaded";
  void loadUploadedHistory(period, metric).catch(() => undefined);
  if (side === "history" || side === "uploaded" || side === "up" || side === "down") {
    for (const p of HISTORY_PERIODS) {
      if (p.id === period) continue;
      void loadUploadedHistory(p.id, metric).catch(() => undefined);
    }
  }
}

function sk(kind: string): HTMLElement {
  return el("span", { className: `sk sk--${kind}`, "aria-hidden": "true" });
}

function wanCardsSkeleton(rowsPerCard: number[] = [6, 3]): HTMLElement[] {
  return rowsPerCard.map((rows) => {
    const card = el("section", { className: "wan-card wan-card--sk", "aria-busy": "true" });
    card.append(
      el("div", { className: "wan-card__head" }, [sk("title"), sk("sub")]),
      sk("hero"),
      sk("bar"),
      el("div", { className: "wan-card__meta" }, [sk("chip"), sk("chip"), sk("chip")]),
    );
    const list = el("div", { className: "wan-engines" });
    for (let i = 0; i < rows; i++) list.append(sk("row"));
    card.append(list);
    return card;
  });
}

function fillHistorySkeleton(host: HTMLElement): void {
  host.setAttribute("aria-busy", "true");
  host.replaceChildren(
    el("div", { className: "upload-history__head" }, [sk("title"), sk("tabs")]),
    sk("hero"),
    sk("bar"),
    sk("chart"),
    sk("facts"),
  );
}

function chartsSkeleton(): HTMLElement {
  const box = el("div", { className: "wan-charts", "aria-busy": "true" });
  box.append(sk("title"), el("div", { className: "wan-charts__grid" }, [sk("mini"), sk("mini")]));
  return box;
}

function revealKids(host: HTMLElement): void {
  staggerIn([...host.children].filter((n) => n instanceof HTMLElement && !n.hidden));
}

async function fetchDelete(path: string, deleteFiles = false): Promise<void> {
  const q = deleteFiles ? "?delete_files=true" : "";
  const res = await fetch(`${API}${path}${q}`, {
    method: "DELETE",
    headers: apiHeaders(false),
  });
  await throwIfNotOk(res);
}

function showToast(message: string, isError = false): void {
  if (toastTimer !== null) clearTimeout(toastTimer);
  document.querySelector(".toast")?.remove();
  const t = el("div", {
    className: `toast${isError ? " toast--error" : ""}`,
    role: "status",
  });
  // «Заголовок\nтело» — длинные имена файлов не режем в одну строку.
  const nl = message.indexOf("\n");
  if (nl >= 0) {
    t.append(
      el("div", { className: "toast__title" }, [message.slice(0, nl)]),
      el("div", { className: "toast__body" }, [message.slice(nl + 1)]),
    );
  } else {
    t.textContent = message;
  }
  document.body.append(t);
  const hold = isError || nl >= 0 ? 5000 : 2500;
  toastTimer = setTimeout(() => t.remove(), hold);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, string> = {},
  children: (string | Node)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "className") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(typeof c === "string" ? document.createTextNode(c) : c);
  return node;
}

const ICON_PATHS: Record<string, string> = {
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  rows: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
  table:
    '<rect x="3" y="3" width="18" height="18" rx="1"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/>',
  upload:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  "file-plus":
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  magnet:
    '<path d="M6 13V8a6 6 0 0 1 12 0v5"/><rect x="2" y="13" width="6" height="7" rx="2"/><rect x="16" y="13" width="6" height="7" rx="2"/>',
  list:
    '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="3" x2="12" y2="15"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  trash:
    '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  play: '<polygon points="5 3 19 12 5 21 5 3"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  "arrow-up": '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  "chevron-down": '<polyline points="6 9 12 15 18 9"/>',
  "chevron-right": '<polyline points="9 18 15 12 9 6"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
  tag:
    '<path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>',
  swap:
    '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  refresh:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  inbox:
    '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  "log-out":
    '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  home: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
  key: '<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
  server:
    '<rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/>',
  "more-horizontal":
    '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
};

/** Инлайновая SVG-иконка (Feather-стиль), наследует цвет текста кнопки. */
function icon(name: keyof typeof ICON_PATHS): HTMLElement {
  const span = el("span", { className: "icon", "aria-hidden": "true" });
  span.innerHTML =
    `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name]}</svg>`;
  return span;
}

/** Квадратная «Обновить» как на главной: hover 50°, клик — полный оборот. */
function refreshIconBtn(onClick: () => void): HTMLButtonElement {
  const btn = el(
    "button",
    {
      type: "button",
      className: "btn btn--ghost btn--sm list-controls__icon",
      title: "Обновить",
      "aria-label": "Обновить",
    },
    [icon("refresh")],
  ) as HTMLButtonElement;
  btn.addEventListener("click", () => {
    btn.classList.remove("is-refreshing");
    void btn.offsetWidth;
    btn.classList.add("is-refreshing");
    window.setTimeout(() => btn.classList.remove("is-refreshing"), 650);
    onClick();
  });
  return btn;
}

// —— Кастомный выпадающий список для <select> ————————————————————————————————
// Нативный <select> оставляем как есть (закрытый вид и вся логика/значение — его),
// но перехватываем ОТКРЫТИЕ и вместо системного меню рисуем свой стилизованный список.
// Опции читаются из select в момент открытия. Пока список открыт, событие
// `cselect-sync` переписывает подписи (счётчики статусов, меток, движков).
let closeActiveCselect: (() => void) | null = null;

/** Ширина <select> по текущей подписи, а не по самому длинному option. */
/** Chromium не перерисовывает закрытый select, если поменять только текст option. */
function repaintSelectLabel(select: HTMLSelectElement): void {
  const index = select.selectedIndex;
  if (index < 0) return;
  const opt = select.options[index];
  if (!opt) return;
  const text = opt.textContent ?? "";
  opt.label = text;
  const clone = opt.cloneNode(false) as HTMLOptionElement;
  for (const attr of Array.from(opt.attributes)) clone.setAttribute(attr.name, attr.value);
  clone.textContent = text;
  opt.replaceWith(clone);
  select.selectedIndex = index;
}

function fitSelectToSelected(select: HTMLSelectElement): void {
  if (!select.isConnected) return;
  const label = select.selectedOptions[0]?.textContent ?? "";
  const cs = getComputedStyle(select);
  const probe = document.createElement("span");
  probe.textContent = label;
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.whiteSpace = "nowrap";
  probe.style.font = cs.font;
  probe.style.letterSpacing = cs.letterSpacing;
  document.body.append(probe);
  const extra =
    (parseFloat(cs.paddingLeft) || 0) +
    (parseFloat(cs.paddingRight) || 0) +
    (parseFloat(cs.borderLeftWidth) || 0) +
    (parseFloat(cs.borderRightWidth) || 0);
  select.style.width = `${Math.ceil(probe.getBoundingClientRect().width + extra + 1)}px`;
  probe.remove();
}

/** Устройство только с тач-вводом (нет мыши/тачпада) — телефон, планшет. */
function coarsePointerOnly(): boolean {
  return window.matchMedia("(pointer: coarse)").matches && !window.matchMedia("(any-pointer: fine)").matches;
}

const selectToggles = new WeakMap<HTMLSelectElement, () => void>();

function enhanceSelect(select: HTMLSelectElement): void {
  if (selectToggles.has(select)) return;

  const panel = el("div", { className: "cselect-panel", role: "listbox" });
  let open = false;
  let panelMotion: MotionCtrl | null = null;
  let opensBelow = true;

  const reposition = (): boolean => {
    const r = select.getBoundingClientRect();
    const gap = 4;
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const wantMax = 320;
    const below = spaceBelow >= Math.min(wantMax, spaceAbove) || spaceBelow >= 200;
    const maxH = Math.max(120, Math.min(wantMax, (below ? spaceBelow : spaceAbove) - gap - 8));
    panel.style.left = `${r.left}px`;
    panel.style.minWidth = `${r.width}px`;
    panel.style.maxWidth = `${Math.max(r.width, 360)}px`;
    panel.style.maxHeight = `${maxH}px`;
    if (below) {
      panel.style.top = `${r.bottom + gap}px`;
      panel.style.bottom = "";
      panel.style.transformOrigin = "50% 0%";
    } else {
      panel.style.top = "";
      panel.style.bottom = `${window.innerHeight - r.top + gap}px`;
      panel.style.transformOrigin = "50% 100%";
    }
    return below;
  };

  const bindItem = (item: HTMLElement, i: number) => {
    item.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const opt = select.options[i];
      if (!opt || opt.disabled) return;
      if (select.selectedIndex !== i) {
        select.selectedIndex = i;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      close();
    });
  };
  const build = () => {
    panel.replaceChildren();
    Array.from(select.options).forEach((opt, i) => {
      const item = el("div", { className: "cselect-option", role: "option" }, [opt.textContent ?? ""]);
      if (i === select.selectedIndex) item.classList.add("is-selected");
      if (opt.disabled) item.classList.add("is-disabled");
      if (opt.dataset.group === "1") item.classList.add("is-group");
      if (opt.dataset.nest === "1") item.classList.add("is-nested");
      bindItem(item, i);
      panel.append(item);
    });
  };
  // Счётчики в option меняются, пока список открыт. Системное меню этого не
  // показывает, своё — переписываем на месте, не закрывая и не анимируя заново.
  const syncOpen = () => {
    if (!open) return;
    const opts = Array.from(select.options);
    const items = Array.from(panel.querySelectorAll<HTMLElement>(".cselect-option"));
    if (items.length !== opts.length) {
      const top = panel.scrollTop;
      build();
      panel.scrollTop = top;
      return;
    }
    opts.forEach((opt, i) => {
      const item = items[i];
      const text = opt.textContent ?? "";
      if (item.textContent !== text) item.textContent = text;
      item.classList.toggle("is-selected", i === select.selectedIndex);
      item.classList.toggle("is-disabled", opt.disabled);
      item.classList.toggle("is-group", opt.dataset.group === "1");
      item.classList.toggle("is-nested", opt.dataset.nest === "1");
    });
  };
  select.addEventListener("cselect-sync", syncOpen);

  const onDocDown = (ev: Event) => {
    if (ev.target !== select && !select.contains(ev.target as Node) && !panel.contains(ev.target as Node)) close();
  };
  const onKeyClose = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      close();
      select.focus();
    }
  };
  const onViewportChange = () => {
    if (open) opensBelow = reposition();
  };

  function open_() {
    if (select.disabled) return;
    closeActiveCselect?.();
    build();
    if (!panel.isConnected) document.body.append(panel);
    opensBelow = reposition();
    open = true;
    select.classList.add("cselect-active");
    panel.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
    document.addEventListener("mousedown", onDocDown, true);
    document.addEventListener("keydown", onKeyClose, true);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange, true);
    closeActiveCselect = close;
    panelMotion = openAnchorPanel(panel, opensBelow ? "top" : "bottom", panelMotion);
    staggerIn(panel.querySelectorAll(".cselect-option"), 0.03, 0);
  }

  function close() {
    if (!open) return;
    open = false;
    select.classList.remove("cselect-active");
    document.removeEventListener("mousedown", onDocDown, true);
    document.removeEventListener("keydown", onKeyClose, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange, true);
    if (closeActiveCselect === close) closeActiveCselect = null;
    panelMotion = closePopPanel(panel, panelMotion);
    panel.remove();
  }

  selectToggles.set(select, () => {
    if (select.disabled) return;
    select.focus({ preventScroll: true });
    open ? close() : open_();
  });
  select.addEventListener("keydown", (ev) => {
    if (ev.key === "F4" && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
      if (!ev.repeat) open ? close() : open_();
      return;
    }
    if (coarsePointerOnly()) return;
    if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(ev.key)) {
      ev.preventDefault();
      if (!open) open_();
    }
  });
}

/** Включает кастомные списки для всех текущих <select> и следит за новыми. */
function initCustomSelects(): void {
  // Отменяем стандартное действие до фазы mousedown, даже для только что
  // вставленного select. Касание и перо оставляют браузеру системный пикер.
  let pressed: HTMLSelectElement | null = null;
  const nativePointers = new WeakSet<HTMLSelectElement>();
  window.addEventListener("pointerdown", event => {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement) || event.button !== 0) return;
    if (event.pointerType === "touch" || event.pointerType === "pen") {
      nativePointers.add(select);
      return;
    }
    nativePointers.delete(select);
    pressed = select;
    event.preventDefault();
    enhanceSelect(select);
    selectToggles.get(select)?.();
  }, { capture: true, passive: false });
  const release = () => { pressed = null; };
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  // Не переключаем список повторно, если после pointerdown пришёл mousedown.
  window.addEventListener("mousedown", event => {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement) || event.button !== 0) return;
    if (nativePointers.delete(select)) return;
    event.preventDefault();
    if (pressed !== select) {
      enhanceSelect(select);
      selectToggles.get(select)?.();
    }
  }, true);
  document.querySelectorAll("select").forEach((s) => enhanceSelect(s as HTMLSelectElement));
  new MutationObserver((muts) => {
    for (const m of muts) {
      m.addedNodes.forEach((n) => {
        if (n instanceof HTMLSelectElement) enhanceSelect(n);
        else if (n instanceof HTMLElement) n.querySelectorAll("select").forEach((s) => enhanceSelect(s as HTMLSelectElement));
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
}

/** Знак живёт на странице в нескольких местах сразу, а одинаковые id ломают
 *  ссылки на градиенты: при удалении одного знака остальные теряют заливку. */
let markSeq = 0;

/**
 * Знак-логотип в шапке: граф раздачи (источник наверху раздаёт двум пирам).
 *
 * Плитка с градиентом, бликом и светлой кромкой — от этого у неё объём.
 * Связи обрываются перед узлами по маске: зазор делает из графа отдельные
 * бусины, а не одну слитную фигуру. Кольцо у источника пробовали, но на
 * шестнадцати пикселях вкладки отверстие схлопывается, поэтому узлы сплошные,
 * а старшинство задано размером.
 */
function brandMark(): HTMLElement {
  const span = el("span", { className: "brand__mark", "aria-hidden": "true" });
  const n = ++markSeq;
  // Оба конца отмерены от акцента, поэтому знак идёт за темой. Тон взят
  // глубже самого акцента: светлый край съедал контраст на мелком размере.
  const light = "color-mix(in srgb, var(--accent) 92%, #fff)";
  const deep = "color-mix(in srgb, var(--accent) 80%, #000)";
  span.innerHTML =
    '<svg viewBox="0 0 32 32" width="34" height="34" xmlns="http://www.w3.org/2000/svg">' +
    "<defs>" +
    `<linearGradient id="rs-tile-${n}" gradientUnits="userSpaceOnUse" x1="2" y1="0" x2="26" y2="32">` +
    `<stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${deep}"/></linearGradient>` +
    `<radialGradient id="rs-sheen-${n}" cx=".24" cy=".18" r=".8">` +
    '<stop offset="0" stop-color="#fff" stop-opacity=".1"/>' +
    '<stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>' +
    `<mask id="rs-cut-${n}"><rect width="32" height="32" fill="#fff"/>` +
    '<circle cx="16" cy="9.6" r="4" fill="#000"/>' +
    '<circle cx="9.3" cy="22.3" r="3.5" fill="#000"/>' +
    '<circle cx="22.7" cy="22.3" r="3.5" fill="#000"/></mask>' +
    "</defs>" +
    `<rect width="32" height="32" rx="8.6" fill="url(#rs-tile-${n})"/>` +
    `<rect width="32" height="32" rx="8.6" fill="url(#rs-sheen-${n})"/>` +
    '<rect x=".85" y=".85" width="30.3" height="30.3" rx="7.75" fill="none" ' +
    'stroke="#fff" stroke-opacity=".16" stroke-width="1.1"/>' +
    `<g mask="url(#rs-cut-${n})" stroke="#fff" stroke-width="2" stroke-linecap="round" fill="none">` +
    '<path d="M16 9.6 9.3 22.3"/><path d="M16 9.6 22.7 22.3"/><path d="M9.3 22.3h13.4"/></g>' +
    '<g fill="#fff">' +
    '<circle cx="16" cy="9.6" r="3"/>' +
    '<circle cx="9.3" cy="22.3" r="2.5"/>' +
    '<circle cx="22.7" cy="22.3" r="2.5"/>' +
    "</g></svg>";
  return span;
}

/** Лого-локап (знак + название + подпись) для шапки. */
function brandLockup(): HTMLElement {
  return el("div", { className: "brand" }, [
    brandMark(),
    el("div", { className: "brand__text" }, [
      el("h1", { className: "brand__name" }, ["RelaySeed"]),
      el("p", { className: "brand__tag" }, ["Управление торрентами"]),
    ]),
  ]);
}

/** Подвал с копирайтом разработчика (общий для всех экранов). */
function appFooter(): HTMLElement {
  const link = el("a", {
    className: "app-footer__link",
    href: "https://hw-s.ru",
    target: "_blank",
    rel: "noopener noreferrer",
  }, ["HW-S.ru"]);
  return el("footer", { className: "app-footer" }, [
    document.createTextNode("Разработано: "),
    link,
    document.createTextNode(" by Hardkor"),
    el("span", { className: "app-footer__ver" }, [` · v${WEB_VERSION}`]),
  ]);
}

// —— Профиль: аватары и карточка в шапке ————————————————————————————————————
// Аватар хранится в БД (users.avatar): либо id пресета, либо data-URL картинки.
// Пусто/"initials" — автоаватар с инициалами по имени.
function avaGrad(id: string, c1: string, c2: string): string {
  return `<linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>`;
}
const AVATARS: Record<string, string> = {
  // Тот же граф, что и в знаке, вдвое крупнее. Зазоры вокруг узлов вырезаны
  // кружками с той же заливкой — градиент отмерен в координатах рисунка,
  // поэтому цвет совпадает точно и маска не нужна.
  brand:
    '<svg viewBox="0 0 64 64"><defs><linearGradient id="agb" gradientUnits="userSpaceOnUse" x1="4" y1="0" x2="52" y2="64"><stop offset="0" stop-color="#3670ed"/><stop offset="1" stop-color="#1e4fbc"/></linearGradient></defs><rect width="64" height="64" fill="url(#agb)"/><g stroke="#fff" stroke-width="4" stroke-linecap="round" fill="none"><path d="M32 19.2 18.6 44.6M32 19.2 45.4 44.6M18.6 44.6h26.8"/></g><g fill="url(#agb)"><circle cx="32" cy="19.2" r="8"/><circle cx="18.6" cy="44.6" r="7"/><circle cx="45.4" cy="44.6" r="7"/></g><g fill="#fff"><circle cx="32" cy="19.2" r="6"/><circle cx="18.6" cy="44.6" r="5"/><circle cx="45.4" cy="44.6" r="5"/></g></svg>',
  aurora: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag1", "#6366f1", "#22d3ee")}</defs><rect width="64" height="64" fill="url(#ag1)"/><circle cx="44" cy="22" r="16" fill="#fff" opacity=".18"/><circle cx="22" cy="46" r="20" fill="#000" opacity=".12"/></svg>`,
  sunset: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag2", "#fb7185", "#f59e0b")}</defs><rect width="64" height="64" fill="url(#ag2)"/><circle cx="32" cy="40" r="12" fill="#fff" opacity=".28"/></svg>`,
  forest: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag3", "#10b981", "#065f46")}</defs><rect width="64" height="64" fill="url(#ag3)"/><path d="M0 44 L20 30 L36 46 L52 28 L64 40 V64 H0Z" fill="#000" opacity=".18"/></svg>`,
  grape: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag4", "#a855f7", "#ec4899")}</defs><rect width="64" height="64" fill="url(#ag4)"/><g fill="#fff" opacity=".85"><circle cx="24" cy="26" r="4"/><circle cx="40" cy="26" r="4"/></g><path d="M22 42q10 10 20 0" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/></svg>`,
  ocean: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag5", "#0ea5e9", "#1e3a8a")}</defs><rect width="64" height="64" fill="url(#ag5)"/><g stroke="#fff" stroke-width="3" fill="none" opacity=".5"><path d="M0 30q8 -6 16 0t16 0 16 0 16 0"/><path d="M0 42q8 -6 16 0t16 0 16 0 16 0"/></g></svg>`,
  hex: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag6", "#334155", "#0f172a")}</defs><rect width="64" height="64" fill="url(#ag6)"/><path d="M32 16 46 24 46 40 32 48 18 40 18 24Z" fill="none" stroke="#38bdf8" stroke-width="3"/></svg>`,
  ember: `<svg viewBox="0 0 64 64"><defs>${avaGrad("ag7", "#f97316", "#b91c1c")}</defs><rect width="64" height="64" fill="url(#ag7)"/><g fill="#fff" opacity=".85"><circle cx="20" cy="20" r="3"/><circle cx="44" cy="18" r="2"/><circle cx="48" cy="40" r="3"/><circle cx="24" cy="46" r="2"/></g></svg>`,
  mono: '<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="#27272a"/><circle cx="32" cy="26" r="11" fill="#a1a1aa"/><path d="M14 56c2-11 10-16 18-16s16 5 18 16Z" fill="#a1a1aa"/></svg>',
};
const AVATAR_IDS = Object.keys(AVATARS);

function initialsSVG(name: string): string {
  const parts = (name || "?").trim().split(/\s+/);
  const ini = ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? parts[0]?.[1] ?? "")).toUpperCase() || "?";
  let h = 0;
  for (const ch of name || "x") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return (
    `<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="hsl(${hue} 55% 45%)"/>` +
    `<text x="32" y="41" font-size="26" font-family="system-ui,sans-serif" font-weight="700" ` +
    `fill="#fff" text-anchor="middle">${ini}</text></svg>`
  );
}

function avatarNode(spec: string, name: string, size: number): HTMLElement {
  const wrap = el("span", { className: "pf-av", style: `width:${size}px;height:${size}px` });
  if (spec.startsWith("data:")) {
    wrap.append(el("img", { src: spec, alt: "", className: "pf-av__img" }));
  } else {
    wrap.innerHTML = spec && spec !== "initials" && AVATARS[spec] ? AVATARS[spec] : initialsSVG(name);
  }
  return wrap;
}

const ROLE_SHORT: Record<Role, string> = {
  viewer: "Наблюдатель",
  operator: "Оператор",
  admin: "Администратор",
};
const ROLE_LABEL: Record<Role, string> = {
  viewer: "Наблюдатель (только чтение)",
  operator: "Оператор (управление раздачами)",
  admin: "Администратор (полный доступ)",
};
const ROLE_VALUES: Role[] = ["admin", "operator", "viewer"];

function roleName(role: string | null | undefined): string {
  if (!role) return "—";
  return ROLE_SHORT[role as Role] ?? role;
}

function fillRoleSelect(sel: HTMLSelectElement, selected?: string): void {
  for (const r of ROLE_VALUES) sel.append(el("option", { value: r }, [ROLE_LABEL[r]]));
  if (selected) sel.value = selected;
}

const profileHosts = new Set<HTMLElement>();

function refreshAllProfiles(): void {
  if (currentMe) {
    for (const node of document.querySelectorAll<HTMLElement>(".cabinet-who .pf-av")) {
      node.replaceWith(avatarNode(currentMe.avatar ?? "", currentMe.name, 44));
    }
  }
  for (const h of [...profileHosts]) {
    if (h.isConnected) paintProfile(h);
    else profileHosts.delete(h);
  }
}

async function doLogout(): Promise<void> {
  try {
    await fetchJson("/auth/logout", { method: "POST" });
  } catch {
    /* ignore */
  }
  setApiKey("");
  currentMe = null;
  currentRole = null;
  showLoginDialog();
}

function paintProfile(host: HTMLElement): void {
  host.replaceChildren();
  host.className = "profile";
  const me = currentMe;
  if (!me) return;
  const name = me.name || "—";
  const role = (me.role ?? "viewer") as Role;
  const avatar = me.avatar ?? "";

  const toggle = el("button", {
    type: "button",
    className: "pf-toggle",
    "aria-haspopup": "true",
    "aria-expanded": "false",
  });
  toggle.append(
    avatarNode(avatar, name, 22),
    el("span", { className: "pf-toggle__name" }, [name]),
    el("span", { className: "pf-caret" }, [icon("chevron-down")]),
  );

  const menu = el("div", { className: "pf-menu", role: "menu" });
  menu.append(
    el("div", { className: "pf-menu__head" }, [
      avatarNode(avatar, name, 40),
      el("div", { className: "pf-menu__id" }, [
        el("div", { className: "pf-menu__name" }, [name]),
        el("div", { className: "pf-menu__role" }, [ROLE_SHORT[role]]),
      ]),
    ]),
  );

  const item = (
    ic: keyof typeof ICON_PATHS,
    label: string,
    onClick: () => void,
    danger = false,
  ): HTMLElement => {
    const b = el(
      "button",
      { type: "button", className: `pf-item${danger ? " pf-item--danger" : ""}`, role: "menuitem" },
      [icon(ic), label],
    );
    b.addEventListener("click", () => {
      close();
      onClick();
    });
    return b;
  };
  menu.append(
    item("home", "Кабинет", () => {
      setHashCabinet();
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }),
    item("swap", "Сменить аккаунт", () => showLoginDialog()),
    item("log-out", "Выйти", () => void doLogout(), true),
  );

  let menuMotion: MotionCtrl | null = null;
  const setOpen = (on: boolean): void => {
    const was = host.classList.contains("is-open");
    if (on === was) return;
    host.classList.toggle("is-open", on);
    toggle.setAttribute("aria-expanded", on ? "true" : "false");
    if (on) {
      document.addEventListener("click", onOutside, true);
      document.addEventListener("keydown", onEsc, true);
      menuMotion = openPopPanel(menu, menuMotion);
    } else {
      document.removeEventListener("click", onOutside, true);
      document.removeEventListener("keydown", onEsc, true);
      menuMotion = closePopPanel(menu, menuMotion);
    }
  };
  const close = (): void => setOpen(false);
  const onOutside = (ev: Event): void => {
    if (!host.contains(ev.target as Node)) close();
  };
  const onEsc = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") close();
  };
  toggle.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeOpenTrays();
    closeOpenCardMenus();
    setOpen(!host.classList.contains("is-open"));
  });
  menu.hidden = true;
  applyPopProgress(menu, 0);
  profileSetOpen.set(host, setOpen);
  host.append(toggle, menu);
}

function profileControl(): HTMLElement {
  const host = el("span", { className: "profile" });
  profileHosts.add(host);
  paintProfile(host);
  return host;
}

type TrayKind = "engines" | "torrents" | "size" | "dl" | "ul" | "uploaded";

const TRAY_SPEC: Record<
  TrayKind,
  {
    title: string;
    ic: keyof typeof ICON_PATHS;
    moreTitle?: string;
    go?: () => void;
  }
> = {
  engines: { title: "Движки", ic: "server", moreTitle: "Настройки", go: setHashSettings },
  torrents: { title: "Раздачи", ic: "list", moreTitle: "Подробнее", go: setHashFarm },
  size: { title: "Объём", ic: "grid", moreTitle: "Подробнее", go: setHashFarmVolume },
  dl: { title: "Скачивание", ic: "download", moreTitle: "Сеть", go: setHashNetworkDownload },
  ul: { title: "Отдача", ic: "upload", moreTitle: "Сеть", go: setHashNetwork },
  uploaded: { title: "Всего отдано", ic: "arrow-up", moreTitle: "Сеть", go: setHashNetworkUploaded },
};

const trayHosts = new Set<HTMLElement>();
let lastEngines: EngineOut[] | null = null;
let lastEngineSizes: Record<string, number> | null = null;
let trayEnginesInflight: Promise<void> | null = null;

function diskUsedPct(e: EngineOut): number | null {
  const total = e.disk_total;
  const free = e.disk_free;
  if (total == null || total <= 0 || free == null) return null;
  return Math.max(0, Math.min(100, Math.round(((total - free) / total) * 100)));
}

const profileSetOpen = new WeakMap<HTMLElement, (on: boolean) => void>();
const traySetOpen = new WeakMap<HTMLElement, (on: boolean) => void>();
const statsDockRoll = new WeakMap<HTMLElement, (on: boolean) => void>();

function closeOpenProfiles(): void {
  for (const h of profileHosts) profileSetOpen.get(h)?.(false);
}

function closeOpenTrays(except?: HTMLElement): void {
  for (const h of trayHosts) {
    if (h === except) continue;
    traySetOpen.get(h)?.(false);
  }
}

const cardMoreHosts = new Set<HTMLElement>();
const cardMoreSetOpen = new WeakMap<HTMLElement, (on: boolean, opts?: { snap?: boolean }) => void>();

const MORE_CLOSED = 32;
const MORE_OPEN_W = 220;

function closeOpenCardMenus(except?: HTMLElement): void {
  for (const h of [...cardMoreHosts]) {
    if (!h.isConnected) {
      cardMoreHosts.delete(h);
      continue;
    }
    if (h === except) continue;
    cardMoreSetOpen.get(h)?.(false, { snap: true });
  }
}

function attachCardMore(
  card: HTMLElement,
  pauseBtn: HTMLButtonElement,
  resumeBtn: HTMLButtonElement,
  delBtn: HTMLButtonElement,
  label?: string | null,
): HTMLElement {
  const more = el("div", { className: "torrent-card__more" });
  cardMoreHosts.add(more);
  const shell = el("div", { className: "torrent-card__more-shell" });
  const moreToggle = el("button", {
    type: "button",
    className: "btn btn--ghost btn--sm torrent-card__more-toggle",
    title: "Действия",
    "aria-label": "Действия",
    "aria-haspopup": "true",
    "aria-expanded": "false",
  }, [icon("more-horizontal")]);
  const moreKids: (string | Node)[] = [];
  const labelText = label?.trim() ?? "";
  if (labelText) {
    moreKids.push(
      el("div", { className: "torrent-card__more-head" }, [
        el("span", { className: "badge badge--label" }, [labelText]),
      ]),
    );
  }
  const ind = el("div", { className: "torrent-card__more-ind" });
  const bar = el("div", { className: "torrent-card__more-bar" });
  moreKids.push(ind, bar, pauseBtn, resumeBtn, delBtn);
  const moreMenu = el("div", { className: "torrent-card__more-menu", role: "menu" }, moreKids);
  pauseBtn.className = "pf-item";
  resumeBtn.className = "pf-item";
  delBtn.className = "pf-item pf-item--danger";
  pauseBtn.setAttribute("role", "menuitem");
  resumeBtn.setAttribute("role", "menuitem");
  delBtn.setAttribute("role", "menuitem");
  const items = [pauseBtn, resumeBtn, delBtn];
  let open = false;
  let closeGen = 0;
  let boxMotion: MotionCtrl | null = null;
  let itemMotion: MotionCtrl[] = [];
  const stopItems = () => {
    for (const m of itemMotion) m.stop();
    itemMotion = [];
  };
  const applyClosedChrome = () => {
    shell.style.width = `${MORE_CLOSED}px`;
    shell.style.height = `${MORE_CLOSED}px`;
    shell.style.borderRadius = "12px";
    moreMenu.style.opacity = "0";
    moreMenu.style.pointerEvents = "none";
    moreToggle.style.opacity = "1";
    moreToggle.style.transform = "scale(1)";
    moreToggle.style.pointerEvents = "auto";
    for (const item of items) {
      item.style.opacity = "0";
      item.style.transform = "translateX(8px)";
    }
    ind.style.opacity = "0";
    bar.style.opacity = "0";
  };
  const placeInd = (item: HTMLButtonElement | null) => {
    if (!item || item.disabled) {
      animate(ind, { opacity: 0 }, { duration: 0.12 });
      animate(bar, { opacity: 0 }, { duration: 0.12 });
      return;
    }
    const danger = item.classList.contains("pf-item--danger");
    ind.classList.toggle("is-danger", danger);
    bar.classList.toggle("is-danger", danger);
    const top = item.offsetTop;
    const h = item.offsetHeight;
    animate(ind, { top, height: h, opacity: 1 }, INDICATOR_SPRING);
    animate(bar, { top: top + Math.max(0, (h - 20) / 2), opacity: 1 }, INDICATOR_SPRING);
  };
  const playItems = (show: boolean) => {
    stopItems();
    const ease = reducedMotion();
    items.forEach((item, i) => {
      if (ease) {
        item.style.opacity = show ? "1" : "0";
        item.style.transform = show ? "none" : "translateX(8px)";
        return;
      }
      if (show) {
        item.style.opacity = "0";
        item.style.transform = "translateX(8px)";
      }
      itemMotion.push(
        animate(
          item,
          { opacity: show ? 1 : 0, x: show ? 0 : 8 },
          {
            delay: show ? 0.06 + i * 0.02 : 0,
            duration: item.classList.contains("pf-item--danger") ? 0.12 : 0.15,
            ease: EASE_OUT_QUINT,
          },
        ) as MotionCtrl,
      );
    });
  };
  const setOpen = (on: boolean, opts?: { snap?: boolean }): void => {
    if (on === open) return;
    open = on;
    more.classList.toggle("is-open", on);
    card.classList.toggle("is-menu-open", on);
    moreToggle.setAttribute("aria-expanded", on ? "true" : "false");
    if (on) {
      document.addEventListener("click", onOutside, true);
      document.addEventListener("keydown", onEsc, true);
      const openH = Math.max(MORE_CLOSED, moreMenu.scrollHeight);
      boxMotion = morphBox(shell, { w: MORE_OPEN_W, h: openH, radius: 14 }, boxMotion);
      if (reducedMotion()) {
        moreToggle.style.opacity = "0";
        moreToggle.style.pointerEvents = "none";
        moreMenu.style.opacity = "1";
        moreMenu.style.pointerEvents = "auto";
        playItems(true);
      } else {
        animate(moreToggle, { opacity: 0, scale: 0.8 }, { duration: 0.15 });
        moreToggle.style.pointerEvents = "none";
        animate(moreMenu, { opacity: 1 }, { duration: 0.2, delay: 0.08 });
        moreMenu.style.pointerEvents = "auto";
        playItems(true);
      }
      return;
    }
    document.removeEventListener("click", onOutside, true);
    document.removeEventListener("keydown", onEsc, true);
    placeInd(null);
    if (opts?.snap || reducedMotion()) {
      closeGen += 1;
      boxMotion?.stop();
      boxMotion = null;
      stopItems();
      applyClosedChrome();
      return;
    }
    animate(moreToggle, { opacity: 1, scale: 1 }, { duration: 0.15, delay: 0.08 });
    moreToggle.style.pointerEvents = "auto";
    animate(moreMenu, { opacity: 0 }, { duration: 0.12 });
    moreMenu.style.pointerEvents = "none";
    playItems(false);
    const my = ++closeGen;
    boxMotion = morphBox(shell, { w: MORE_CLOSED, h: MORE_CLOSED, radius: 12 }, boxMotion);
    void boxMotion.finished.then(() => {
      if (my !== closeGen || open) return;
      applyClosedChrome();
    });
  };
  const closeMore = (): void => setOpen(false);
  const onOutside = (ev: Event): void => {
    if (!more.contains(ev.target as Node)) closeMore();
  };
  const onEsc = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") closeMore();
  };
  moreToggle.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeOpenProfiles();
    closeOpenTrays();
    closeOpenCardMenus(more);
    setOpen(!open);
  });
  for (const btn of items) {
    btn.addEventListener("click", () => closeMore());
    btn.addEventListener("mouseenter", () => {
      if (open) placeInd(btn);
    });
    btn.addEventListener("mouseleave", () => {
      if (open) placeInd(null);
    });
  }
  applyClosedChrome();
  cardMoreSetOpen.set(more, setOpen);
  shell.append(moreToggle, moreMenu);
  more.append(shell);
  return more;
}

function refreshTrayEngines(): Promise<void> {
  if (trayEnginesInflight) return trayEnginesInflight;
  trayEnginesInflight = fetchJson<EngineOut[]>("/engines")
    .then((rows) => {
      rows.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
      lastEngines = rows;
      fillAllTrays();
    })
    .catch(() => {
      if (!lastEngines) lastEngines = [];
      fillAllTrays();
    })
    .finally(() => {
      trayEnginesInflight = null;
    });
  return trayEnginesInflight;
}

function trayKindOf(host: HTMLElement): TrayKind {
  const k = host.dataset.kind;
  if (k === "torrents" || k === "size" || k === "dl" || k === "ul" || k === "uploaded") return k;
  return "engines";
}

function trayEngineIds(): string[] {
  if (lastEngines?.length) return lastEngines.map((e) => e.id);
  const ids = new Set<string>([
    ...Object.keys(lastSessionStats?.by_engine ?? {}),
    ...Object.keys(lastEngineSizes ?? {}),
  ]);
  return [...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function trayEngineOnline(id: string): boolean {
  const rec = lastEngines?.find((e) => e.id === id);
  if (rec) return rec.online !== false;
  const ses = lastSessionStats?.by_engine?.[id];
  if (ses) return !ses.error;
  return true;
}

const fmtInt: TickFmt = (v) => String(Math.round(Math.max(0, v)));
const fmtPctTick: TickFmt = (v) => `${Math.round(Math.max(0, Math.min(100, v)))}%`;
const fmtBytesTick: TickFmt = (v) => fmtBytes(Math.max(0, v));
const fmtRateTick: TickFmt = (v) => fmtRate(v);

function traySummaryTick(kind: TrayKind): { n: number | null; fmt: TickFmt } {
  const stats = lastSessionStats;
  if (kind === "engines") {
    let ok: number | null = null;
    let total = 0;
    if (stats?.engines_ok != null && stats.engines_total != null) {
      ok = stats.engines_ok;
      total = stats.engines_total;
    } else if (lastEngines?.length) {
      ok = lastEngines.filter((e) => e.online !== false).length;
      total = lastEngines.length;
    }
    return { n: ok, fmt: (v) => `${fmtInt(v)}/${total}` };
  }
  if (kind === "torrents") return { n: lastCatalogTotal ?? (stats ? stats.torrents : null), fmt: fmtInt };
  if (kind === "size") return { n: stats?.total_size ?? lastTotalContentSize ?? null, fmt: fmtBytesTick };
  if (kind === "dl") return { n: (stats?.download_rate ?? 0) + fileUploadInboundTotal(), fmt: fmtRateTick };
  if (kind === "ul") return { n: stats?.upload_rate ?? 0, fmt: fmtRateTick };
  return { n: stats?.total_uploaded ?? null, fmt: fmtBytesTick };
}

function traySummaryLabel(kind: TrayKind): string {
  const t = traySummaryTick(kind);
  return t.n == null ? "…" : t.fmt(t.n);
}

type TrayBits = {
  n: number | null;
  fmt: TickFmt;
  sub: string;
  subN: number | null;
  subFmt: TickFmt;
  title: string;
  online: boolean;
};

function trayRowBits(kind: TrayKind, id: string): TrayBits {
  const rec = lastEngines?.find((e) => e.id === id);
  const online = trayEngineOnline(id);
  const ses = lastSessionStats?.by_engine?.[id];
  const files = fileUploadInboundByEngine()[id] ?? 0;
  if (kind === "engines") {
    const pct = rec ? diskUsedPct(rec) : null;
    const torrents = ses && !ses.error ? ses.torrents : undefined;
    return {
      n: pct ?? torrents ?? null,
      fmt: pct != null ? fmtPctTick : fmtInt,
      sub: !online ? "нет связи" : pct != null ? "диск занят" : torrents != null ? "раздач" : "онлайн",
      subN: null,
      subFmt: fmtInt,
      title: rec?.disk_free != null ? `${id} · свободно ${fmtBytes(rec.disk_free)}` : id,
      online,
    };
  }
  if (kind === "torrents") {
    const n = catalogTorrentCount(id, online, ses && !ses.error ? ses.torrents : undefined);
    const active = ses && !ses.error ? ses.torrents_active : undefined;
    return {
      n: n ?? null,
      fmt: fmtInt,
      sub: !online ? "нет связи" : active != null ? "актив." : "раздач",
      subN: !online ? null : (active ?? null),
      subFmt: (v) => `${fmtInt(v)} актив.`,
      title: id,
      online,
    };
  }
  if (kind === "size") {
    const bytes = lastEngineSizes?.[id];
    const n = catalogTorrentCount(id, online, ses && !ses.error ? ses.torrents : undefined);
    return {
      n: bytes ?? null,
      fmt: fmtBytesTick,
      sub: !online ? "нет связи" : n != null ? "раздач" : "объём",
      subN: !online ? null : (n ?? null),
      subFmt: (v) => `${fmtInt(v)} раздач`,
      title: id,
      online,
    };
  }
  if (kind === "dl") {
    const n = (ses && !ses.error ? ses.download_rate ?? 0 : 0) + files;
    return {
      n,
      fmt: fmtRateTick,
      sub: !online ? "нет связи" : files > 0 ? "файлы" : "скачивание",
      subN: !online || files <= 0 ? null : files,
      subFmt: (v) => `файлы ${fmtRateTick(v)}`,
      title: id,
      online,
    };
  }
  if (kind === "ul") {
    const n = ses && !ses.error ? ses.upload_rate : undefined;
    return {
      n: n ?? null,
      fmt: fmtRateTick,
      sub: !online ? "нет связи" : "отдача",
      subN: null,
      subFmt: fmtInt,
      title: id,
      online,
    };
  }
  const n = ses && !ses.error ? ses.total_uploaded : undefined;
  return {
    n: n ?? null,
    fmt: fmtBytesTick,
    sub: !online ? "нет связи" : "отдано",
    subN: null,
    subFmt: fmtInt,
    title: id,
    online,
  };
}

function paintTrayRow(row: HTMLElement, kind: TrayKind, id: string): void {
  const bits = trayRowBits(kind, id);
  row.classList.toggle("tray-row--down", !bits.online);
  row.title = bits.title;
  const value = row.querySelector(".tray-row__value");
  const sub = row.querySelector(".tray-row__sub");
  if (value instanceof HTMLElement) value.textContent = bits.n == null ? "—" : bits.fmt(bits.n);
  if (sub instanceof HTMLElement) {
    sub.textContent = bits.subN != null ? bits.subFmt(bits.subN) : bits.sub;
  }
}

function makeTrayRow(host: HTMLElement, kind: TrayKind, id: string): HTMLElement {
  const row = el("button", {
    type: "button",
    className: "tray-row",
    role: "menuitem",
    "data-engine": id,
  });
  row.append(
    el("span", { className: "tray-row__icon" }, [icon("server")]),
    el("span", { className: "tray-row__name" }, [id]),
    el("span", { className: "tray-row__right" }, [
      el("span", { className: "tray-row__value" }),
      el("span", { className: "tray-row__sub" }),
    ]),
  );
  row.addEventListener("click", () => {
    traySetOpen.get(host)?.(false);
    openTrayRow(kind, id);
  });
  paintTrayRow(row, kind, id);
  return row;
}

function fillTray(host: HTMLElement): void {
  const kind = trayKindOf(host);
  const val = host.querySelector(".tray-toggle__val");
  if (val instanceof HTMLElement) {
    const t = traySummaryTick(kind);
    if (t.n == null) val.textContent = "…";
    else tickNumber(val, t.n, t.fmt);
  }
  const list = host.querySelector(".tray-menu__list");
  if (!list) return;
  const ids = trayEngineIds();
  if (!lastEngines && ids.length === 0) {
    list.replaceChildren(el("div", { className: "tray-empty" }, ["Загрузка…"]));
    return;
  }
  if (ids.length === 0) {
    list.replaceChildren(el("div", { className: "tray-empty" }, ["Движки недоступны"]));
    return;
  }
  const rows = [...list.querySelectorAll<HTMLElement>(":scope > .tray-row")];
  const same = rows.length === ids.length && rows.every((row, i) => row.dataset.engine === ids[i]);
  if (!same) {
    list.replaceChildren();
    for (const id of ids) list.append(makeTrayRow(host, kind, id));
    return;
  }
  for (const row of rows) paintTrayRow(row, kind, row.dataset.engine ?? "");
}

function openTrayRow(kind: TrayKind, id: string): void {
  if (kind === "engines") {
    showEngineDetailModal(id, id);
    return;
  }
  if (kind === "torrents" || kind === "size") {
    listEngineFilter = id;
    lsSet("ui.engine", id);
    if (kind === "size") {
      listSort = "size";
      lsSet("ui.sort", listSort);
    }
    setHashList();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    return;
  }
  const side: Exclude<NetworkSide, "history"> =
    kind === "dl" ? "down" : kind === "uploaded" ? "uploaded" : "up";
  goNetwork(side, id);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

function fillAllTrays(): void {
  for (const h of [...trayHosts]) {
    if (h.isConnected) fillTray(h);
    else trayHosts.delete(h);
  }
}

function placeTrayMenu(host: HTMLElement, menu: HTMLElement): void {
  const toggle = host.querySelector(".tray-toggle");
  if (!(toggle instanceof HTMLElement)) return;
  const r = toggle.getBoundingClientRect();
  const gap = 4;
  const mw = Math.min(248, window.innerWidth - 16);
  const idx = host.parentElement ? [...host.parentElement.children].indexOf(host) : 2;
  menu.style.position = "fixed";
  menu.style.width = `${mw}px`;
  menu.style.top = `${Math.round(r.bottom + gap)}px`;
  // Телефон: чипы стоят сеткой — меню под своим чипом, прижато в пределах экрана.
  const mobile = window.innerWidth <= 640;
  if (mobile ? r.left + r.width / 2 < window.innerWidth / 2 : idx >= 0 && idx < 2) {
    const left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.right = "auto";
  } else {
    const right = Math.max(8, window.innerWidth - r.right);
    menu.style.left = "auto";
    menu.style.right = `${Math.round(right)}px`;
  }
}

function paintTray(host: HTMLElement): void {
  const kind = trayKindOf(host);
  const spec = TRAY_SPEC[kind];
  host.replaceChildren();
  host.className = "tray";
  host.dataset.kind = kind;
  const toggle = el("button", {
    type: "button",
    className: "tray-toggle",
    "aria-haspopup": "true",
    "aria-expanded": "false",
    "aria-label": spec.title,
  });
  toggle.append(icon(spec.ic), el("span", { className: "tray-toggle__val" }, [traySummaryLabel(kind)]));

  const menu = el("div", { className: "tray-menu", role: "menu" });
  const head = el("div", { className: "tray-menu__head" }, [
    el("div", { className: "tray-menu__title" }, [icon(spec.ic), el("span", {}, [spec.title])]),
  ]);
  if (spec.go && spec.moreTitle) {
    const more = el("button", {
      type: "button",
      className: "tray-menu__more",
      title: spec.moreTitle,
      "aria-label": spec.moreTitle,
    });
    more.append(icon("more-horizontal"));
    more.addEventListener("click", (ev) => {
      ev.stopPropagation();
      traySetOpen.get(host)?.(false);
      spec.go?.();
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    head.append(more);
  }
  menu.append(head, el("div", { className: "tray-menu__list" }));

  let menuMotion: MotionCtrl | null = null;
  const onPlace = (): void => placeTrayMenu(host, menu);
  const onOutside = (ev: Event): void => {
    if (!host.contains(ev.target as Node) && !menu.contains(ev.target as Node)) {
      setOpen(false);
    }
  };
  const onEsc = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") setOpen(false);
  };
  const setOpen = (on: boolean): void => {
    const was = host.classList.contains("is-open");
    if (on === was) return;
    host.classList.toggle("is-open", on);
    toggle.setAttribute("aria-expanded", on ? "true" : "false");
    if (on) {
      document.addEventListener("click", onOutside, true);
      document.addEventListener("keydown", onEsc, true);
      window.addEventListener("resize", onPlace);
      window.addEventListener("scroll", onPlace, true);
      placeTrayMenu(host, menu);
      // rise 0: без translateY — иначе меню «проваливается» вниз от кнопки.
      menuMotion = openPopPanel(menu, menuMotion, 0);
      void refreshTrayEngines();
    } else {
      document.removeEventListener("click", onOutside, true);
      document.removeEventListener("keydown", onEsc, true);
      window.removeEventListener("resize", onPlace);
      window.removeEventListener("scroll", onPlace, true);
      menuMotion = closePopPanel(menu, menuMotion);
    }
    const dock = host.closest(".stats-dock");
    if (dock instanceof HTMLElement) statsDockRoll.get(dock)?.(on || dock.matches(":hover"));
  };
  toggle.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeOpenProfiles();
    closeOpenCardMenus();
    closeOpenTrays(host);
    setOpen(!host.classList.contains("is-open"));
  });
  menu.hidden = true;
  applyPopProgress(menu, 0, 0);
  traySetOpen.set(host, setOpen);
  host.append(toggle, menu);
  fillTray(host);
}

function miniTrayControl(kind: TrayKind): HTMLElement {
  const host = el("span", { className: "tray", "data-kind": kind });
  trayHosts.add(host);
  paintTray(host);
  if (kind === "engines") void refreshTrayEngines();
  return host;
}

function statsDock(metaEl: HTMLElement): HTMLElement {
  const traysInner = el("div", { className: "stats-dock__trays-inner" }, [
    miniTrayControl("torrents"),
    miniTrayControl("size"),
    miniTrayControl("dl"),
    miniTrayControl("ul"),
    miniTrayControl("uploaded"),
    miniTrayControl("engines"),
  ]);
  const trays = el("div", { className: "stats-dock__trays" }, [traysInner]);
  const dock = el("div", { className: "stats-dock" }, [trays, metaEl]);
  let roll = 0;
  let rollWidth = 0;
  let rollMotion: MotionCtrl | null = null;
  let rollTickGen = 0;
  const applyRoll = (p: number) => {
    roll = Math.min(1, Math.max(0, p));
    const px = Math.round(roll * rollWidth);
    trays.style.width = `${px}px`;
    trays.style.maxWidth = `${px}px`;
    trays.style.opacity = String(roll);
    trays.style.pointerEvents = roll > 0.12 ? "auto" : "none";
    dock.classList.toggle("is-expanded", roll > 0.08);
  };
  const setRoll = (on: boolean) => {
    if (dock.querySelector(".tray.is-open")) on = true;
    const to = on ? 1 : 0;
    if (Math.abs(roll - to) < 0.001) return;
    const from = roll;
    const my = ++rollTickGen;
    rollMotion?.stop();
    if (on && from < 0.2) {
      lockTickMinWidth(dock, CHIP_TICK_SEL);
      rollWidth = Math.ceil(traysInner.scrollWidth);
      holdTicks(dock, CHIP_TICK_SEL);
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      applyRoll(to);
      if (!on) {
        rollWidth = 0;
        trays.style.width = "";
        unlockTickMinWidth(dock, CHIP_TICK_SEL);
      }
      return;
    }
    rollMotion = animate(from, to, {
      ...POP_SPRING,
      onUpdate: (v) => applyRoll(Number(v)),
    }) as MotionCtrl;
    void rollMotion.finished.then(() => {
      if (my !== rollTickGen) return;
      if (on) {
        releaseTicks(dock, CHIP_TICK_SEL);
        return;
      }
      rollWidth = 0;
      trays.style.width = "";
      unlockTickMinWidth(dock, CHIP_TICK_SEL);
    });
  };
  statsDockRoll.set(dock, setRoll);
  dock.addEventListener("mouseenter", () => setRoll(true));
  dock.addEventListener("mouseleave", () => setRoll(false));
  applyRoll(0);
  return dock;
}

function downscaleImage(dataUrl: string, max = 128): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("no canvas ctx"));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      try {
        resolve(canvas.toDataURL("image/webp", 0.85));
      } catch {
        resolve(canvas.toDataURL("image/png"));
      }
    };
    img.onerror = () => reject(new Error("bad image"));
    img.src = dataUrl;
  });
}

function openAvatarPicker(): void {
  const me = currentMe;
  if (!me) return;
  let sel = me.avatar ?? "";
  const name = me.name || "—";

  const overlay = el("div", { className: "modal-overlay" });
  const dialog = el("div", {
    className: "modal-dialog",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "avatar-dialog-title",
  });
  let dismiss: () => Promise<void> = async () => {
    overlay.remove();
  };
  const close = (): void => {
    void dismiss();
  };

  const preview = el("div", { className: "avatar-preview" });
  const grid = el("div", { className: "avatar-grid" });
  const fileInput = el("input", {
    type: "file",
    accept: "image/*",
    className: "file-input",
    hidden: "",
  }) as HTMLInputElement;

  const renderPreview = (): void => {
    preview.replaceChildren(
      avatarNode(sel, name, 72),
      el("div", { className: "avatar-preview__txt" }, [
        el("div", { className: "avatar-preview__name" }, [name]),
        el("div", { className: "field__hint" }, [
          sel.startsWith("data:") ? "Своя картинка" : sel && sel !== "initials" ? sel : "Инициалы (по имени)",
        ]),
      ]),
    );
  };

  const renderGrid = (): void => {
    grid.replaceChildren();
    const ids = [...AVATAR_IDS, "initials"];
    for (const id of ids) {
      const isSel = sel === id || (id === "initials" && (sel === "" || sel === "initials"));
      const tile = el("button", {
        type: "button",
        className: `avatar-tile${isSel ? " sel" : ""}`,
        title: id,
      });
      tile.append(avatarNode(id === "initials" ? "initials" : id, name, 52));
      tile.addEventListener("click", () => {
        sel = id === "initials" ? "initials" : id;
        renderGrid();
        renderPreview();
      });
      grid.append(tile);
    }
    const isCustom = sel.startsWith("data:");
    const upload = el("button", {
      type: "button",
      className: `avatar-tile avatar-tile--upload${isCustom ? " sel" : ""}`,
      title: "Загрузить свой",
    });
    if (isCustom) upload.append(avatarNode(sel, name, 52));
    else upload.append(icon("plus"), el("span", {}, ["Свой"]));
    upload.addEventListener("click", () => fileInput.click());
    grid.append(upload);
  };

  fileInput.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) {
      showToast("Файл слишком большой (до 8 МБ)", true);
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        sel = await downscaleImage(String(reader.result), 128);
        renderGrid();
        renderPreview();
      } catch {
        showToast("Не удалось обработать изображение", true);
      }
    };
    reader.readAsDataURL(f);
  });

  const saveBtn = el("button", { type: "button", className: "btn btn--primary btn--sm" }, ["Сохранить"]);
  saveBtn.addEventListener("click", async () => {
    saveBtn.setAttribute("disabled", "");
    try {
      const value = sel === "initials" ? "" : sel;
      await fetchJson("/auth/me/avatar", {
        method: "PUT",
        body: JSON.stringify({ avatar: value }),
      });
      if (currentMe) currentMe.avatar = value;
      refreshAllProfiles();
      showToast("Аватар обновлён");
      close();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Не удалось сохранить аватар", true);
      saveBtn.removeAttribute("disabled");
    }
  });
  const cancelBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Отмена"]);
  cancelBtn.addEventListener("click", close);

  const body = el("div", { className: "modal-body" }, [
    preview,
    el("p", { className: "field__label" }, ["Выберите аватар"]),
    grid,
    fileInput,
  ]);
  if (me.source !== "session") {
    body.append(
      el("p", { className: "field__hint" }, [
        "Аватар сохраняется только для аккаунтов (вход по логину). Для доступа по API-ключу он не запоминается.",
      ]),
    );
  }

  dialog.append(
    modalHead("Аватар профиля", "avatar-dialog-title", close),
    body,
    el("div", { className: "modal-actions" }, [cancelBtn, saveBtn]),
  );
  overlay.append(dialog);
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  dismiss = presentModal(overlay);
  renderPreview();
  renderGrid();
}

type PasswordDialogOpts = { kind: "self" } | { kind: "reset"; userId: number; username: string };

function openPasswordDialog(opts: PasswordDialogOpts): void {
  const overlay = el("div", { className: "modal-overlay" });
  const dialog = el("div", {
    className: "modal-dialog",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "password-dialog-title",
  });
  let dismiss: () => Promise<void> = async () => {
    overlay.remove();
  };
  const close = (): void => {
    void dismiss();
  };

  const currentInput = el("input", {
    type: "password",
    autocomplete: "current-password",
  }) as HTMLInputElement;
  const nextInput = el("input", {
    type: "password",
    autocomplete: "new-password",
  }) as HTMLInputElement;
  const againInput = el("input", {
    type: "password",
    autocomplete: "new-password",
  }) as HTMLInputElement;
  const errLine = el("p", { className: "login-error", hidden: "" });

  const title = opts.kind === "self" ? "Сменить пароль" : `Пароль для «${opts.username}»`;
  const bodyKids: HTMLElement[] = [];
  if (opts.kind === "self") {
    bodyKids.push(field("Текущий пароль", currentInput));
  } else {
    bodyKids.push(
      el("p", { className: "field__hint" }, [
        "Старый пароль не нужен. После смены человеку придётся войти заново.",
      ]),
    );
  }
  bodyKids.push(
    field("Новый пароль", nextInput, "Не меньше 6 символов"),
    field("Ещё раз", againInput),
    errLine,
  );

  const saveBtn = el("button", { type: "button", className: "btn btn--primary btn--sm" }, ["Сохранить"]);
  const fail = (msg: string): void => {
    errLine.textContent = msg;
    errLine.hidden = false;
  };
  const submit = async (): Promise<void> => {
    errLine.hidden = true;
    const next = nextInput.value;
    const again = againInput.value;
    if (next.length < 6) {
      fail("Новый пароль — минимум 6 символов");
      return;
    }
    if (next !== again) {
      fail("Новые пароли не совпадают");
      return;
    }
    if (opts.kind === "self") {
      const current = currentInput.value;
      if (!current) {
        fail("Введите текущий пароль");
        return;
      }
      if (next === current) {
        fail("Новый пароль совпадает со старым");
        return;
      }
    }
    saveBtn.setAttribute("disabled", "");
    try {
      if (opts.kind === "self") {
        await fetchJson("/auth/me/password", {
          method: "PUT",
          body: JSON.stringify({ current_password: currentInput.value, password: next }),
        });
        showToast("Пароль обновлён");
      } else {
        await fetchJson(`/auth/users/${opts.userId}`, {
          method: "PATCH",
          body: JSON.stringify({ password: next }),
        });
        showToast(`Пароль для «${opts.username}» обновлён`);
      }
      close();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
      saveBtn.removeAttribute("disabled");
    }
  };
  saveBtn.addEventListener("click", () => void submit());
  for (const inp of [currentInput, nextInput, againInput]) {
    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void submit();
    });
  }
  const cancelBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Отмена"]);
  cancelBtn.addEventListener("click", close);

  dialog.append(
    modalHead(title, "password-dialog-title", close),
    el("div", { className: "modal-body" }, bodyKids),
    el("div", { className: "modal-actions" }, [cancelBtn, saveBtn]),
  );
  overlay.append(dialog);
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  dismiss = presentModal(overlay);
  (opts.kind === "self" ? currentInput : nextInput).focus();
}

// Роутинг через History API (чистые пути, без "#"). nginx отдаёт index.html на любой путь
// (try_files … /index.html), поэтому /torrent/1 и /settings работают и при перезагрузке.
function parseRoute(): Route {
  const path = window.location.pathname;
  const m = /^\/torrent\/(\d+)\/?$/.exec(path);
  if (m) return { view: "detail", id: Number(m[1]) };
  if (path === "/settings" || path === "/settings/") return { view: "settings" };
  if (path === "/cabinet" || path === "/cabinet/") return { view: "cabinet" };
  if (path === "/network/download" || path === "/network/download/") {
    return { view: "network", side: "down" };
  }
  if (path === "/network/uploaded" || path === "/network/uploaded/") {
    return { view: "network", side: "uploaded" };
  }
  if (path === "/network/history" || path === "/network/history/") {
    return { view: "network", side: "history" };
  }
  if (path === "/network" || path === "/network/") return { view: "network", side: "up" };
  if (path === "/farm/volume" || path === "/farm/volume/") return { view: "farm", side: "size" };
  if (path === "/farm" || path === "/farm/") return { view: "farm", side: "torrents" };
  return { view: "list" };
}

function currentPath(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function routeEngineId(): string {
  return new URLSearchParams(window.location.search).get("engine")?.trim() ?? "";
}

function pushPath(path: string): void {
  if (currentPath() !== path) {
    window.history.pushState(null, "", path);
  }
}

function networkPath(side: NetworkSide, engineId?: string): string {
  const base =
    side === "down"
      ? "/network/download"
      : side === "uploaded"
        ? "/network/uploaded"
        : side === "history"
          ? "/network/history"
          : "/network";
  if (!engineId) return base;
  return `${base}?engine=${encodeURIComponent(engineId)}`;
}

function setHashList(): void {
  pushPath("/");
}

function setHashDetail(id: number): void {
  pushPath(`/torrent/${id}`);
}

function setHashSettings(): void {
  pushPath("/settings");
}

function setHashCabinet(): void {
  pushPath("/cabinet");
}

function setHashNetwork(): void {
  pushPath(networkPath("up"));
}

function setHashNetworkDownload(): void {
  pushPath(networkPath("down"));
}

function setHashNetworkUploaded(): void {
  pushPath(networkPath("uploaded"));
}

function setHashNetworkHistory(): void {
  pushPath(networkPath("history"));
}

function farmPath(side: FarmSide): string {
  return side === "size" ? "/farm/volume" : "/farm";
}

function setHashFarm(): void {
  pushPath(farmPath("torrents"));
}

function setHashFarmVolume(): void {
  pushPath(farmPath("size"));
}

type OverviewTab = FarmSide | NetworkSide;

function overviewTabOf(route: Route): OverviewTab | null {
  if (route.view === "farm" || route.view === "network") return route.side;
  return null;
}

function bindSlidingTabs(bar: HTMLElement): void {
  const thumb = bar.querySelector<HTMLElement>(".wan-tabs__thumb");
  if (!thumb) return;
  let hover: HTMLElement | null = null;
  const active = () => bar.querySelector<HTMLElement>(".wan-tab.is-active");
  const place = (btn: HTMLElement | null, instant = false) => {
    if (!btn || btn.offsetWidth === 0) return;
    const next = { left: btn.offsetLeft, top: btn.offsetTop, width: btn.offsetWidth, height: btn.offsetHeight };
    if (instant || reducedMotion()) {
      Object.assign(thumb.style, {
        left: `${next.left}px`,
        top: `${next.top}px`,
        width: `${next.width}px`,
        height: `${next.height}px`,
        opacity: "1",
      });
      return;
    }
    animate(thumb, { ...next, opacity: 1 }, INDICATOR_SPRING);
  };
  const follow = (btn: HTMLElement | null, instant = false) => {
    hover = btn;
    place(btn ?? active(), instant);
  };
  let centered = false;
  const ro = new ResizeObserver(() => {
    place(hover ?? active(), true);
    // Телефон: лента вкладок листается внутри себя — один раз показываем активную.
    const a = active();
    if (!centered && a && bar.scrollWidth > bar.clientWidth + 1) {
      centered = true;
      bar.scrollLeft = Math.max(0, a.offsetLeft - (bar.clientWidth - a.offsetWidth) / 2);
    }
  });
  ro.observe(bar);
  for (const btn of bar.querySelectorAll<HTMLElement>(".wan-tab")) {
    btn.addEventListener("pointerenter", () => follow(btn));
    btn.addEventListener("focus", () => follow(btn));
  }
  bar.addEventListener("pointerleave", () => follow(null));
  bar.addEventListener("focusout", () => {
    queueMicrotask(() => {
      if (!bar.contains(document.activeElement)) follow(null);
    });
  });
}

function overviewTabs(): HTMLElement {
  const current = overviewTabOf(parseRoute());
  const bar = el("div", { className: "wan-tabs wan-tabs--overview", role: "tablist", "aria-label": "Разрез фермы" });
  bar.append(el("span", { className: "wan-tabs__thumb", "aria-hidden": "true" }));
  const items: { id: OverviewTab; label: string; go: () => void }[] = [
    { id: "torrents", label: "Раздачи", go: setHashFarm },
    { id: "size", label: "Объём", go: setHashFarmVolume },
    { id: "down", label: "Скачивание", go: setHashNetworkDownload },
    { id: "up", label: "Отдача", go: setHashNetwork },
    { id: "uploaded", label: "Всего отдано", go: setHashNetworkUploaded },
    { id: "history", label: "История", go: setHashNetworkHistory },
  ];
  for (const it of items) {
    const on = current === it.id;
    const btn = el("button", { type: "button", className: "wan-tab", role: "tab" }, [it.label]) as HTMLButtonElement;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
    btn.addEventListener("click", () => {
      if (on) return;
      it.go();
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    bar.append(btn);
  }
  bindSlidingTabs(bar);
  return bar;
}

function overviewHeader(title: string, hint: string): HTMLElement {
  return el("header", { className: "app-header" }, [
    el("div", { className: "app-header__lead" }, [
      el("h1", {}, [title]),
      el("p", { className: "field__hint" }, [hint]),
    ]),
    el("div", { className: "app-header__actions" }, [overviewTabs(), profileControl()]),
  ]);
}

function goNetwork(side: Exclude<NetworkSide, "history">, engineId?: string): void {
  pushPath(networkPath(side, engineId));
}

const BACK_CHEVRON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4l-4 4 4 4"/></svg>';

/** Кнопка «‹ К списку раздач» в стиле кнопок пагинатора. */
function backButton(label = "К списку раздач"): HTMLAnchorElement {
  const a = el("a", { href: "/", className: "back-link" }) as HTMLAnchorElement;
  a.innerHTML = BACK_CHEVRON_SVG;
  a.append(el("span", {}, [label]));
  return a;
}

function navLink(_label: string, onClick: () => void): HTMLElement {
  const a = backButton();
  a.addEventListener("click", (ev) => {
    ev.preventDefault();
    onClick();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  return a;
}

function fmtPercent(v: number | null | undefined): string {
  if (typeof v !== "number" || Number.isNaN(v)) return "0%";
  return `${Math.max(0, Math.min(100, v * 100)).toFixed(1)}%`;
}

function checkRateText(status: string, rate: number | null | undefined): string {
  if (status !== "checking" || !rate || rate <= 0) return "";
  return fmtRate(rate);
}

function fmtRate(v: number | null | undefined): string {
  if (!v || v <= 0) return "—";
  const kb = v / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB/s`;
  return `${(kb / 1024).toFixed(1)} MB/s`;
}

function fmtBytes(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v) || v < 0) return "—";
  if (v === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let n = v;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  if (i === 0) return `${n} ${units[i]}`;
  const digits = i === 1 ? 0 : 1;
  return `${n.toFixed(digits)} ${units[i]}`;
}

function fmtRatio(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v) || v < 0) return "—";
  if (v >= 1000) return "∞";
  return v.toFixed(2);
}

function fmtAddedCell(iso: string | null | undefined): Node {
  if (!iso) return document.createTextNode("—");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return document.createTextNode("—");
  const short = d.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return el("span", { className: "ttable__date", title: d.toLocaleString("ru-RU") }, [short]);
}

function fmtEta(seconds: number | null | undefined): string {
  if (seconds == null || seconds <= 0 || !Number.isFinite(seconds)) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}д ${h}ч`;
  if (h > 0) return `${h}ч ${m}м`;
  if (m > 0) return `${m}м ${s}с`;
  return `${s}с`;
}

const FILE_PRIORITY_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: "Не качать" },
  { value: 1, label: "Низкий" },
  { value: 4, label: "Обычный" },
  { value: 7, label: "Высокий" },
];

async function postAction(path: string): Promise<void> {
  await fetchJson(path, { method: "POST" });
}

async function loadSessionStats(): Promise<SessionStats | null> {
  try {
    return await fetchJson<SessionStats>("/session/stats");
  } catch {
    return null;
  }
}

function statChip(
  value: string,
  label: string,
  accent?: "dl" | "ul",
  flash?: boolean,
  onClick?: { hint: string; run: () => void },
): HTMLElement {
  const cls =
    `stat-chip${accent ? ` stat-chip--${accent}` : ""}${flash ? " stat-chip--flash" : ""}` +
    (onClick ? " stat-chip--link" : "");
  const body = [
    el("div", { className: "stat-chip__value" }, [value]),
    el("div", { className: "stat-chip__label" }, [label]),
  ];
  if (!onClick) return el("div", { className: cls }, body);
  const btn = el("button", { type: "button", className: cls, title: onClick.hint }, body);
  btn.addEventListener("click", onClick.run);
  return btn;
}

// `changed` — набор ключей чипов, чьё значение изменилось с прошлого рендера: их подсвечиваем.
const uploadSamples: { at: number; rate: number }[] = [];

function sampleUpload(rate: number | null | undefined): void {
  if (rate == null || !Number.isFinite(rate) || rate < 0) return;
  const at = Date.now();
  while (uploadSamples.length && uploadSamples[0].at < at - 900000) uploadSamples.shift();
  const last = uploadSamples[uploadSamples.length - 1];
  if (last && at - last.at < 1000) last.rate = rate;
  else uploadSamples.push({ at, rate });
}

function paintUploadChart(host: HTMLElement): void {
  const samples = uploadSamples.filter(p => p.at >= Date.now() - 900000);
  if (samples.length < 2) {
    host.textContent = "Собираем замеры скорости…";
    return;
  }
  const start = samples[0].at;
  const end = samples[samples.length - 1].at;
  const peak = Math.max(...samples.map(p => p.rate));
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 280;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const fill = ctx.createLinearGradient(0, 0, 0, 280);
  fill.addColorStop(0, "#3985ff55");
  fill.addColorStop(1, "#3985ff00");
  ctx.fillStyle = fill;
  ctx.strokeStyle = "#3985ff";
  ctx.lineWidth = 5;
  ctx.lineCap = "round";
  let left = 0;
  let right = 0;
  const finish = () => {
    ctx.stroke();
    ctx.lineTo(right, 280);
    ctx.lineTo(left, 280);
    ctx.fill();
  };
  samples.forEach((p, i) => {
    const x = (p.at - start) * 1200 / Math.max(1, end - start);
    const y = 272 - p.rate * 250 / Math.max(peak, 1);
    if (!i || p.at - samples[i - 1].at > 12000) {
      if (i) finish();
      ctx.beginPath();
      ctx.moveTo(x, y);
      left = x;
    }
    ctx.lineTo(x, y);
    right = x;
  });
  finish();
  host.replaceChildren(canvas, el("div", { className: "rate-axis" }, [
    el("span", {}, [formatTime(new Date(start))]),
    el("span", {}, ["Пик " + fmtRate(peak)]),
    el("span", {}, [formatTime(new Date(end))]),
  ]));
}

function mountSessionBar(stats: SessionStats | null, changed?: Set<string>): HTMLElement {
  const bar = el("div", { className: "session-bar" });
  if (!stats) {
    bar.append(el("span", { className: "session-bar__muted" }, ["Статистика недоступна"]));
    return bar;
  }
  const f = (k: string) => Boolean(changed?.has(k));
  bar.append(
    statChip(`${lastCatalogTotal ?? stats.torrents}`, `Раздач · ${stats.torrents_active} актив.`, undefined, f("torrents"), {
      hint: "Показать раздачи по каналам и движкам",
      run: () => {
        setHashFarm();
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      },
    }),
  );
  if (stats.total_size != null) {
    bar.append(
      statChip(fmtBytes(stats.total_size), "Объём раздач", undefined, f("size"), {
        hint: "Показать объём по каналам и движкам",
        run: () => {
          setHashFarmVolume();
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        },
      }),
    );
  }
  bar.append(
    statChip(`↓ ${fmtRate((stats.download_rate ?? 0) + fileUploadInboundTotal())}`, "Скачивание", "dl", f("dl"), {
      hint: "Показать скачивание по каналам и движкам",
      run: () => {
        setHashNetworkDownload();
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      },
    }),
    statChip(`↑ ${fmtRate(stats.upload_rate)}`, "Отдача", "ul", f("ul"), {
      hint: "Показать отдачу по каналам и движкам",
      run: () => {
        setHashNetwork();
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      },
    }),
    statChip(fmtBytes(stats.total_uploaded), "Всего отдано", undefined, f("uploaded"), {
      hint: "Показать всего отдано по каналам и движкам",
      run: () => {
        setHashNetworkUploaded();
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      },
    }),
  );
  return bar;
}

/** Скелетоны на время первой загрузки списка — вместо пустоты/скачка. */
function renderSkeletons(listEl: HTMLElement, n = 6): void {
  const box = el("div", { className: "skeleton-list", "aria-hidden": "true" });
  for (let i = 0; i < n; i++) {
    box.append(
      el("div", { className: "skeleton-card" }, [
        el("div", { className: "skeleton-line skeleton-line--title" }),
        el("div", { className: "skeleton-line skeleton-line--sub" }),
        el("div", { className: "skeleton-bar" }),
      ]),
    );
  }
  listEl.replaceChildren(box);
}

type SpeedAction = "engines" | "wan" | "clear" | "undo";
type SpeedRule = {
  base: number[];
  download?: { rate: number; until: number };
  upload?: { rate: number; until: number };
};
type SpeedState = {
  revision: number;
  policy: Record<string, SpeedRule>;
  pending: string[];
  now: number;
  undo?: { ids: string[]; items: Record<string, SpeedRule> };
  history: { at: number; actor: string; action: SpeedAction; ids: string[]; wan: string;
    minutes: number; until?: number; download: number | null; upload: number | null }[];
};

function mountBatchLimits() {
  const root = el("div", { className: "batch-layout" });
  const table = el("div", { className: "batch-table" });
  const groups = el("div", { className: "batch-actions" });
  const notice = el("div", { className: "field__hint" });
  const result = el("div", { className: "batch-result", role: "status" });
  const count = el("strong");
  const tags = el("div", { className: "batch-actions" });
  const input = () => el("input", { type: "number", min: "0", step: "1", placeholder: "Не менять" }) as HTMLInputElement;
  const dl = input(), ul = input();
  let state: SpeedState | null = null;
  const scope = el("select", { className: "select", "aria-label": "Режим скорости" }) as HTMLSelectElement;
  const duration = el("select", { className: "select", "aria-label": "Срок действия" }) as HTMLSelectElement;
  for (const [value, title] of [["0","Постоянно"],["15","15 минут"],["60","1 час"],["180","3 часа"],["custom","До даты и времени"]]) {
    duration.append(el("option", { value }, [title]));
  }
  const deadline = el("input", { type: "datetime-local", "aria-label": "Срок в местном времени" }) as HTMLInputElement;
  deadline.hidden = true;
  duration.onchange = () => { deadline.hidden = duration.value !== "custom"; };
  const summary = el("div", { className: "speed-summary" });
  const history = el("details", { className: "panel speed-history" });
  const undo = el("button", { type: "button", className: "btn btn--sm" }, ["Отменить последнее"]) as HTMLButtonElement;
  const clear = el("button", { type: "button", className: "btn btn--sm btn--danger" }, ["Снять все лимиты"]) as HTMLButtonElement;
  undo.disabled = clear.disabled = true;
  const actions = el("div", { className: "batch-actions" }, [undo, clear]);
  const status = el("div", { className: "field__hint", role: "status" });
  const hint = el("small");
  const apply = el("button", { type: "submit", className: "btn btn--primary" }, ["Применить"]) as HTMLButtonElement;
  const editor = el("form", { className: "panel batch-editor" }, [
    el("h2", {}, ["Изменить выбранные"]), scope, hint,
    el("div", { className: "batch-selection" }, [count, tags]),
    el("div", { className: "batch-fields" }, [
      el("label", {}, ["↓ Скачивание, КБ/с", dl]),
      el("label", {}, ["↑ Отдача, КБ/с", ul]),
    ]),
    el("small", {}, ["Пустое поле сохраняет текущий лимит. 0 снимает ограничение."]),
    duration, deadline, apply,
  ]);
  const panel = el("section", { className: "panel batch-list" }, [
    el("div", { className: "batch-head" }, [
      el("h2", {}, ["Выберите движки"]), refreshIconBtn(() => void load()),
    ]), groups, notice, table,
  ]);
  root.append(panel, el("div", { className: "batch-side" }, [editor, actions, result, status, summary]), history);
  let engines: EngineOut[] = [];
  let links: WanLinkOut[] = [];
  const selected = new Set<string>();
  const checks = new Map<string, HTMLInputElement>();
  const free = new Map<string, HTMLElement>();
  const display = (rate?: number | null) => rate ? (rate / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 3 }) : "∞";

  const title = (action: SpeedAction) => ({
    engines: "На каждый движок", wan: "Общий лимит WAN", clear: "Снять все лимиты", undo: "Отмена изменения",
  })[action];
  const period = (time: number) => new Date(time * 1000).toLocaleString("ru-RU");
  const valueText = (n: number | null) => n == null ? "без изменений" : n === 0 ? "без лимита" : display(n) + " КБ/с";
  const nameOf = (key: string) => key.startsWith("w:")
    ? links.find(l => l.id === key.slice(2))?.name ?? key.slice(2) : key.slice(2);
  const describe = (item: SpeedRule, now: number) => (["download", "upload"] as const).map((field, j) => {
    const timer = item[field];
    const base = valueText(item.base[j]);
    return (j ? "↑ " : "↓ ") + (timer && timer.until > now
      ? valueText(timer.rate) + " до " + period(timer.until) + ", затем " + base : base);
  }).join(" · ");
  function showPolicy(next: SpeedState) {
    state = next;
    clear.disabled = false;
    undo.disabled = !next.undo;
    status.textContent = next.pending.length ? "Ожидают применения или повтора: " + next.pending.join(", ") : "";
    summary.replaceChildren();
    for (const [key, item] of Object.entries(next.policy)) {
      if ((key.startsWith("w:") && item.base.some(Boolean)) || (item.upload?.until ?? 0) > next.now || (item.download?.until ?? 0) > next.now) {
        summary.append(el("div", {}, [el("strong", {}, [nameOf(key)]), " · " + describe(item, next.now)]));
      }
    }
    history.replaceChildren(el("summary", {}, ["История изменений · " + next.history.length]));
    for (const event of next.history) {
      const what = event.action === "wan" ? nameOf("w:" + event.wan) : title(event.action);
      history.append(el("div", {}, [
        el("strong", {}, [period(event.at) + " · " + event.actor]),
        el("div", {}, [what + " · " + event.ids.join(", ")]),
        ...(["engines", "wan"].includes(event.action) ? [el("small", {}, [
          "↓ " + valueText(event.download) + " · ↑ " + valueText(event.upload) +
          (event.until ? " · до " + period(event.until) : " · постоянно"),
        ])] : []),
      ]));
    }
  }
  function setScope() {
    const link = links.find(l => l.id === scope.value);
    if (link) {
      selected.clear();
      for (const id of link.engines) if (checks.has(id)) selected.add(id);
    }
    hint.textContent = link
      ? "Общий бюджет канала распределяется по нагрузке. Индивидуальные ограничения сохраняются."
      : "Указанная скорость применяется отдельно к каждому выбранному движку.";
    update();
  }
  scope.onchange = setScope;
  function update() {
    count.textContent = selected.size + " из " + engines.length;
    tags.replaceChildren();
    for (const [id, check] of checks) {
      check.checked = selected.has(id);
      check.disabled = !!scope.value;
      if (check.checked) tags.append(el("span", {}, [id]));
    }
    apply.textContent = scope.value ? "Применить на канал" : "Применить · " + selected.size;
    apply.disabled = !state || !selected.size || (!dl.value && !ul.value);
  }
  editor.addEventListener("input", update);
  function preset(name: string, members: string[], title = name) {
    const btn = el("button", { type: "button", className: "btn btn--sm", title }, [name]) as HTMLButtonElement;
    btn.disabled = members.length > 0 && !members.some(id => checks.has(id));
    btn.onclick = () => {
      scope.value = "";
      scope.dispatchEvent(new Event("change"));
      selected.clear();
      for (const id of members) if (checks.has(id)) selected.add(id);
      update();
    };
    groups.append(btn);
  }
  function renderTable() {
    const body = el("tbody");
    checks.clear();
    free.clear();
    for (const e of engines) {
      const check = el("input", { type: "checkbox" }) as HTMLInputElement;
      check.onchange = () => {
        if (check.checked) selected.add(e.id);
        else selected.delete(e.id);
        update();
      };
      checks.set(e.id, check);
      const disk = el("td", {}, [e.disk_free == null ? "—" : fmtBytes(e.disk_free)]);
      free.set(e.id, disk);
      const channels = links.filter(l => l.engines.includes(e.id)).map(l => l.name);
      body.append(el("tr", {}, [
        el("td", {}, [el("label", {}, [check, e.id]), ...(e.online === false ? [el("small", {}, ["Офлайн"])] : [])]),
        el("td", {}, [channels.join(", ") || "—"]), disk,
        el("td", {}, [display(e.download_limit)]), el("td", {}, [display(e.upload_limit)]),
      ]));
    }
    for (const id of selected) if (!checks.has(id)) selected.delete(id);
    table.replaceChildren(engines.length ? el("table", {}, [
      el("thead", {}, [el("tr", {}, ["Движок", "Канал", "Свободно", "↓ КБ/с", "↑ КБ/с"].map(t => el("th", {}, [t])))]),
      body,
    ]) : "Движков нет");
    groups.replaceChildren();
    preset("Все", engines.map(e => e.id));
    for (const link of links) if (link.engines.length) preset(link.name, link.engines, link.router || link.id);
    preset("Снять выбор", []);
    update();
  }
  const read = () => fetchJson<EngineOut[]>("/engines", { cache: "no-store" });
  async function load() {
    if (root.inert) return;
    root.inert = true;
    notice.textContent = "Загрузка…";
    try {
      const [rows, network, next] = await Promise.all([
        read(), fetchJson<NetworkLinksOut>("/network/links").catch(() => null),
        fetchJson<SpeedState>("/speed-policy", { cache: "no-store" }),
      ]);
      engines = rows;
      links = network?.links ?? [];
      const previous = scope.value;
      scope.replaceChildren(el("option", { value: "" }, ["На каждый движок"]));
      for (const link of links) {
        if (link.engines.length) scope.append(el("option", { value: link.id }, ["Общий лимит · " + link.name]));
      }
      if (links.some(l => l.id === previous)) scope.value = previous;
      scope.dispatchEvent(new Event("change"));
      showPolicy(next);
      notice.textContent = network?.links ? "" : "Каналы недоступны. Можно выбрать движки вручную.";
      renderTable();
      setScope();
    } catch (e) {
      notice.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      root.inert = false;
    }
  }
  async function submitChange(action: SpeedAction) {
    if (root.inert || !state) return;
    const setting = action === "wan" || action === "engines";
    if (setting && (apply.disabled || !editor.reportValidity())) return;
    const revision = state.revision;
    const ids = Array.from(selected);
    const download = setting && dl.value !== "" ? Number(dl.value) * 1024 : null;
    const upload = setting && ul.value !== "" ? Number(ul.value) * 1024 : null;
    if ([download, upload].some(v => v != null && (v > 2147483647 || !Number.isSafeInteger(v)))) {
      showToast("Слишком большая скорость", true);
      return;
    }
    const minutes = !setting ? 0 : duration.value === "custom"
      ? Math.ceil((new Date(deadline.value).getTime() - Date.now()) / 60000) : Number(duration.value);
    if (!Number.isFinite(minutes) || minutes > 525600 || (setting && duration.value === "custom" && minutes < 1)) {
      showToast("Выберите будущее время в пределах года", true);
      return;
    }
    const until = setting && duration.value === "custom" ? new Date(deadline.value).getTime() / 1000 : null;
    const wan = action === "wan" ? scope.value : "";
    const lines = [title(action)];
    if (setting) {
      lines.push((wan ? nameOf("w:" + wan) + " · " : "") + ids.join(", "),
        "↓ " + valueText(download) + " · ↑ " + valueText(upload),
        minutes ? "До " + period(until ?? Date.now() / 1000 + minutes * 60) : "Постоянно, с отменой таймера изменённого направления");
      for (const k of wan ? ["w:" + wan] : ids.map(id => "e:" + id)) {
        lines.push(nameOf(k) + " сейчас: " + describe(state.policy[k] ?? { base: [0, 0] }, state.now));
      }
    } else if (action === "clear") {
      lines.push("Снять постоянные и временные ограничения скорости всех движков и WAN?",
        "Квоты и лимиты отдельных раздач сохранятся.",
        Array.from(new Set([...engines.map(e => e.id), ...Object.keys(state.policy).filter(k => k.startsWith("e:")).map(nameOf)])).join(", "));
    } else if (state.undo) {
      lines.push("Восстановить прежние настройки?", state.undo.ids.join(", "));
      for (const [k, item] of Object.entries(state.undo.items)) lines.push(nameOf(k) + " · " + describe(item, state.now));
    } else return;
    if (!window.confirm(lines.join("\n"))) return;
    root.inert = true;
    result.textContent = "Сохранение…";
    try {
      const next = await fetchJson<SpeedState>("/speed-policy", {
        method: "POST", body: JSON.stringify({ action, ids: setting ? ids : [], revision, download, upload, wan, minutes, until }),
      });
      showPolicy(next);
      dl.value = ul.value = "";
      result.textContent = "Настройки сохранены.";
      await refreshRows();
    } catch (e) {
      result.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      root.inert = false;
      update();
    }
  }
  editor.onsubmit = ev => { ev.preventDefault(); void submitChange(scope.value ? "wan" : "engines"); };
  clear.onclick = () => void submitChange("clear");
  undo.onclick = () => void submitChange("undo");
  async function refreshRows() {
    try {
      engines = await read();
      renderTable();
      setScope();
    } catch {
      notice.textContent = "Не удалось обновить список движков";
    }
  }
  let checking = false;
  let checkedAt = 0;
  async function sync() {
    if (!root.isConnected || !root.getClientRects().length || root.inert || checking || Date.now() - checkedAt < 5000) return;
    checking = true;
    checkedAt = Date.now();
    try {
      const next = await fetchJson<SpeedState>("/speed-policy", { cache: "no-store" });
      if (root.inert || !root.isConnected || (state && next.revision < state.revision)) return;
      if (state && next.revision !== state.revision) {
        notice.textContent = "Настройки изменены в другом окне. Обновите список перед сохранением.";
        return;
      }
      showPolicy(next);
    } catch {
      status.textContent = "Не удалось проверить применение лимитов";
    } finally {
      checking = false;
    }
  }
  update();
  void load();
  return {
    root, sync,
    updateSpace(stats: SessionStats) {
      for (const [id, cell] of free) {
        const e = stats.by_engine?.[id];
        if (e) cell.textContent = e.stale || e.disk_free == null ? "—" : fmtBytes(e.disk_free);
      }
    },
  };
}

function mountLimitSections(batch: HTMLElement): HTMLElement {
  const tabs = el("div", { className: "batch-actions limit-tabs" });
  const root = el("div", { className: "limit-sections" }, [tabs]);
  const sections: [string, HTMLElement[]][] = [
    ["Скорость", [el("div", { className: "limit-hint" }, [
      "Выберите движки или общий лимит WAN. В таблице указаны постоянные лимиты в КБ/с.",
    ]), batch]],
    ["Квоты по меткам", [mountQuotasPanel()]],
    ["Сеть и соединения", [el("div", { className: "panel limit-panel network-settings" }, [
      mountNetSettingsPanel(), mountAnnounceSettingsPanel(), mountUnchokeSettingsPanel(), mountPrivateMaintenancePanel(),
    ])]],
  ];
  if (isAdmin()) sections.push(["Загрузка и очереди", [
    el("div", { className: "panel limit-panel limit-editor" }, [mountUploadLimitsPanel(), mountWorkQueuesPanel()]),
  ]]);
  const panes = sections.map(([title, panels]) => {
    const button = el("button", { type: "button", className: "btn btn--sm" }, [title]);
    const pane = el("div", { className: "limit-section" }, panels);
    tabs.append(button);
    root.append(pane);
    button.onclick = () => select(button);
    return { button, pane };
  });
  function select(target: HTMLElement) {
    for (const { button, pane } of panes) {
      button.setAttribute("aria-pressed", String(button === target));
      pane.hidden = button !== target;
    }
  }
  select(panes[0].button);
  return root;
}

type QuotaItem = {
  label: string;
  upload_quota: number | null;
  uploaded_total: number;
  enabled: boolean;
  exceeded: boolean;
  percent: number | null;
  paused_count: number;
  since: string | null;
};

const GIB = 1024 * 1024 * 1024;

type NetSettingsOut = { dht: boolean; pex: boolean; lsd: boolean; applied?: number; errors?: number };

function limitField(label: string, control: HTMLElement, range?: string) {
  return el("label", { className: "limits-form__field" }, [
    label, control, ...(range ? [el("span", { className: "limit-range" }, [range])] : []),
  ]);
}

function limitRow(title: string, hint: string, controls: HTMLElement, actions: HTMLElement[], result: HTMLElement) {
  result.setAttribute("role", "status");
  return el("section", { className: "network-row" }, [
    el("div", {}, [el("strong", {}, [title]), el("p", { className: "field__hint" }, [hint])]),
    controls,
    el("div", { className: "btn-row" }, actions),
    result,
  ]);
}

function mountNetSettingsPanel(): HTMLElement {
  const result = el("p", { className: "field__hint" }, ["Загрузка…"]);
  const keys = ["dht", "pex", "lsd"] as const;
  const descriptions = ["Глобальный поиск", "Обмен пирами", "Локальная сеть"];
  let saved: NetSettingsOut;
  const toggles = keys.map((key, i) => {
    const input = el("input", { type: "checkbox", role: "switch" }) as HTMLInputElement;
    input.disabled = true;
    input.dataset.key = key;
    input.addEventListener("change", () => void apply(key, input.checked));
    const row = el("label", { className: "net-toggle", title: descriptions[i] }, [key.toUpperCase(), input]);
    return { key, input, row };
  });

  function render(state: NetSettingsOut) {
    saved = state;
    for (const { key, input } of toggles) {
      input.checked = state[key];
      input.disabled = false;
    }
  }

  async function apply(key: typeof keys[number], enabled: boolean) {
    for (const { input } of toggles) input.disabled = true;
    result.textContent = "Применяю…";
    try {
      const values = { [key]: enabled };
      const state = await fetchJson<NetSettingsOut>("/settings/net", {
        method: "POST", body: JSON.stringify(values),
      });
      render(state);
      result.textContent = state.errors
        ? `Применено на движках: ${state.applied ?? 0}, ошибок: ${state.errors}.`
        : "";
      showToast(result.textContent || "Настройки поиска пиров применены", !!state.errors);
    } catch (e) {
      render(saved);
      result.textContent = e instanceof Error ? e.message : String(e);
      showToast(result.textContent, true);
    }
  }

  void fetchJson<NetSettingsOut>("/settings/net").then(state => {
    render(state);
    result.textContent = "";
  }).catch(() => {
    result.textContent = "Не удалось загрузить настройки поиска пиров. Обновите страницу.";
  });
  return limitRow("Поиск пиров", "На всех движках, кроме приватных раздач.",
    el("div", { className: "net-toggles" }, toggles.map(t => t.row)),
    [el("span", { className: "field__hint" }, ["Автосохранение"])], result);
}

type UnchokeSettingsOut = {
  unchoke_slots_limit: number;
  seed_choking_algorithm: string;
  applied?: number;
  errors?: number;
};

type AnnounceSettingsOut = { announce_url: string; applied?: number; errors?: number };

function mountAnnounceSettingsPanel(): HTMLElement {
  const input = el("input", {
    type: "url",
    placeholder: "https://rdbtr.rudub.space/announce.php",
    spellcheck: "false",
  }) as HTMLInputElement;
  input.style.width = "100%";
  const saveBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Применить"]);
  const clearBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Очистить"]);
  const result = el("p", { className: "field__hint" }, [""]);

  const apply = async (announce_url: string) => {
    saveBtn.disabled = true;
    clearBtn.disabled = true;
    result.textContent = "Применяю…";
    try {
      const saved = await fetchJson<AnnounceSettingsOut>("/settings/announce", {
        method: "POST",
        body: JSON.stringify({ announce_url }),
      });
      input.value = saved.announce_url;
      result.textContent = saved.announce_url
        ? `Применено на движках: ${saved.applied ?? 0}${saved.errors ? `, ошибок: ${saved.errors}` : ""}.`
        : `Анонсер очищен. Движков: ${saved.applied ?? 0}${saved.errors ? `, ошибок: ${saved.errors}` : ""}.`;
      showToast(saved.announce_url ? "Анонсер применён" : "Анонсер очищен");
    } catch (e) {
      result.textContent = e instanceof Error ? e.message : String(e);
      showToast(result.textContent, true);
    } finally {
      saveBtn.disabled = false;
      clearBtn.disabled = false;
    }
  };

  saveBtn.addEventListener("click", () => {
    void apply(input.value.trim());
  });
  clearBtn.addEventListener("click", () => {
    void apply("");
  });
  void (async () => {
    try {
      const saved = await fetchJson<AnnounceSettingsOut>("/settings/announce");
      input.value = saved.announce_url;
    } catch {
      /* ignore */
    }
  })();
  return limitRow("Анонсер", "Только для новых .torrent. Пустой адрес отключает трекер.",
    el("label", { className: "limits-form__field" }, ["Адрес трекера", input]), [saveBtn, clearBtn], result);
}

function mountUnchokeSettingsPanel(): HTMLElement {
  const slots = el("input", { type: "number", min: "-1", max: "256" }) as HTMLInputElement;
  const algo = el("select", { className: "select" }) as HTMLSelectElement;
  for (const [value, label] of [
    ["fastest_upload", "Самый быстрый"],
    ["round_robin", "По очереди"],
    ["anti_leech", "Резать личей"],
  ] as const) {
    algo.append(el("option", { value }, [label]));
  }
  const saveBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Применить"]);
  const revertBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Сбросить"]);
  revertBtn.title = "8 слотов, самый быстрый";
  const result = el("p", { className: "field__hint" }, [""]);

  const setAll = (s: UnchokeSettingsOut) => {
    slots.value = String(s.unchoke_slots_limit);
    algo.value = s.seed_choking_algorithm;
  };

  const apply = async (body: { unchoke_slots_limit: number; seed_choking_algorithm: string }) => {
    saveBtn.disabled = true;
    revertBtn.disabled = true;
    result.textContent = "Применяю…";
    try {
      const s = await fetchJson<UnchokeSettingsOut>("/settings/unchoke", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setAll(s);
      result.textContent = `Применено на движках: ${s.applied ?? 0}${s.errors ? `, ошибок: ${s.errors}` : ""}.`;
      showToast("Настройки раздачи применены");
    } catch (e) {
      result.textContent = e instanceof Error ? e.message : String(e);
      showToast(result.textContent, true);
    } finally {
      saveBtn.disabled = false;
      revertBtn.disabled = false;
    }
  };

  saveBtn.addEventListener("click", () => {
    void apply({
      unchoke_slots_limit: Number(slots.value),
      seed_choking_algorithm: algo.value,
    });
  });
  revertBtn.addEventListener("click", () => {
    void apply({ unchoke_slots_limit: 8, seed_choking_algorithm: "fastest_upload" });
  });

  void (async () => {
    try {
      setAll(await fetchJson<UnchokeSettingsOut>("/settings/unchoke"));
    } catch {
      /* ignore */
    }
  })();

  return limitRow("Слоты отдачи", "Общие для каждого движка. −1 включает автоматический выбор.",
    el("div", { className: "limits-form" }, [
      el("label", { className: "limits-form__field" }, ["Слоты", slots]),
      el("label", { className: "limits-form__field" }, ["Алгоритм", algo]),
    ]), [saveBtn, revertBtn], result);
}

type UploadLimitsOut = { max_parallel_uploads: number; chunk_concurrency: number };

function mountUploadLimitsPanel(): HTMLElement {
  const parallelInput = el("input", {
    type: "number",
    min: "1",
    max: "8",
    className: "input",
  }) as HTMLInputElement;
  const chunkInput = el("input", {
    type: "number",
    min: "1",
    max: "8",
    className: "input",
  }) as HTMLInputElement;
  const saveBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Сохранить"]);
  const result = el("p", { className: "field__hint" }, [""]);

  const clamp = (raw: string, fallback: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(8, Math.round(n)));
  };

  const setAll = (s: UploadLimitsOut) => {
    parallelInput.value = String(s.max_parallel_uploads);
    chunkInput.value = String(s.chunk_concurrency);
  };

  const load = async () => {
    try {
      setAll(await fetchJson<UploadLimitsOut>("/settings/upload"));
    } catch {
      /* ignore */
    }
  };

  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    result.textContent = "Сохраняю…";
    try {
      const s = await fetchJson<UploadLimitsOut>("/settings/upload", {
        method: "POST",
        body: JSON.stringify({
          max_parallel_uploads: clamp(parallelInput.value, 4),
          chunk_concurrency: clamp(chunkInput.value, 4),
        }),
      });
      setAll(s);
      applyUploadLimits(s);
      result.textContent = `Параллельных файлов: ${s.max_parallel_uploads}, чанков: ${s.chunk_concurrency}.`;
      showToast("Лимиты загрузки сохранены");
    } catch (e) {
      result.textContent = e instanceof Error ? e.message : String(e);
      showToast(result.textContent, true);
    } finally {
      saveBtn.disabled = false;
    }
  });

  const panel = limitRow("Загрузка файлов",
    "Для HDD рекомендуем один файл и 2–4 чанка. Очередь учтёт изменения сразу после сохранения.",
    el("div", { className: "limit-fields" }, [
      limitField("Файлов одновременно", parallelInput, "1–8"),
      limitField("Чанков на файл", chunkInput, "1–8"),
    ]), [saveBtn], result);
  void load();
  return panel;
}

type WorkQueuesOut = {
  migrate_per_engine: number;
  hash_per_engine: number;
  disk_per_engine?: number;
  applied?: number;
  errors?: number;
};

function mountWorkQueuesPanel(): HTMLElement {
  const migrateInput = el("input", {
    type: "number",
    min: "1",
    max: "16",
    className: "input",
  }) as HTMLInputElement;
  const hashInput = el("input", {
    type: "number",
    min: "1",
    max: "8",
    className: "input",
  }) as HTMLInputElement;
  const diskInput = el("input", {
    type: "number",
    min: "1",
    max: "8",
    className: "input",
  }) as HTMLInputElement;
  const saveBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Сохранить"]);
  const result = el("p", { className: "field__hint" }, [""]);

  const clamp = (raw: string, fallback: number, lo: number, hi: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, Math.round(n)));
  };

  const setAll = (s: WorkQueuesOut) => {
    migrateInput.value = String(s.migrate_per_engine);
    hashInput.value = String(s.hash_per_engine);
    diskInput.value = String(s.disk_per_engine ?? 4);
  };

  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    result.textContent = "Сохраняю…";
    try {
      const s = await fetchJson<WorkQueuesOut>("/settings/work-queues", {
        method: "POST",
        body: JSON.stringify({
          migrate_per_engine: clamp(migrateInput.value, 4, 1, 16),
          hash_per_engine: clamp(hashInput.value, 2, 1, 8),
          disk_per_engine: clamp(diskInput.value, 4, 1, 8),
        }),
      });
      setAll(s);
      result.textContent = `SSD: переносов ${s.migrate_per_engine}, проверок ${s.hash_per_engine}. HDD: слотов диска ${s.disk_per_engine ?? 4}.`;
      showToast("Очереди сохранены");
    } catch (e) {
      result.textContent = e instanceof Error ? e.message : String(e);
      showToast(result.textContent, true);
    } finally {
      saveBtn.disabled = false;
    }
  });

  const panel = limitRow("Перенос и проверка",
    "На SSD лимиты раздельные для каждого движка. На HDD перенос и сборка имеют приоритет перед ожидающими проверками и делят с ними слоты диска.",
    el("div", { className: "limit-fields" }, [
      limitField("SSD · переносы", migrateInput, "1–16"),
      limitField("SSD · проверки", hashInput, "1–8"),
      limitField("HDD · слоты", diskInput, "1–8"),
    ]), [saveBtn], result);
  void (async () => {
    try {
      setAll(await fetchJson<WorkQueuesOut>("/settings/work-queues"));
    } catch {
      /* ignore */
    }
  })();
  return panel;
}

function mountPrivateMaintenancePanel(): HTMLElement {
  const btn = el("button", { type: "button", className: "btn btn--sm network-private" }, [
    "Проверить все раздачи",
  ]);
  const result = el("p", { className: "field__hint" }, [""]);
  btn.addEventListener("click", async () => {
    if (!window.confirm("Проверить все раздачи и отключить DHT, PEX и LSD у приватных?")) return;
    btn.disabled = true;
    result.textContent = "Обрабатываю…";
    try {
      const r = await fetchJson<{ checked: number; applied: number; private: number; errors: number }>(
        "/torrents/maintenance/reapply-private",
        { method: "POST" },
      );
      result.textContent = `Проверено ${r.checked}, приватных ${r.private}, ошибок ${r.errors}.`;
      showToast("Приватный режим применён");
    } catch (e) {
      result.textContent = e instanceof Error ? e.message : String(e);
      showToast(result.textContent, true);
    } finally {
      btn.disabled = false;
    }
  });
  return limitRow("Приватные трекеры", "Отключить DHT, PEX и LSD для существующих приватных раздач.",
    el("span"), [btn], result);
}

function mountQuotasPanel(): HTMLElement {
  const panel = el("section", { className: "panel limit-panel limit-editor quota-editor" });
  const labelSelect = el("select", { className: "select" }) as HTMLSelectElement;
  const quotaInput = el("input", { type: "number", min: "0", step: "0.1", placeholder: "0" }) as HTMLInputElement;
  const addBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Задать"]);
  const list = el("div", { className: "quota-entries" });
  const head = el("div", { className: "quota-heading" }, ["Установленные квоты"]);
  panel.append(limitRow("Квота по метке",
    "При достижении лимита отдачи активные раздачи метки встанут на паузу. Сброс обнулит счётчик и возобновит их.",
    el("div", { className: "limit-fields" }, [
      limitField("Метка", labelSelect), limitField("Лимит, ГиБ", quotaInput),
    ]), [addBtn], el("p", { className: "field__hint" })), head, list);

  const loadLabels = async () => {
    try {
      const labels = await fetchJson<string[]>("/labels");
      labelSelect.replaceChildren();
      if (labels.length === 0) {
        labelSelect.append(el("option", { value: "" }, ["Нет меток"]));
        return;
      }
      for (const l of labels) labelSelect.append(el("option", { value: l }, [l]));
    } catch {
      labelSelect.replaceChildren(el("option", { value: "" }, ["Ошибка загрузки меток"]));
    }
  };

  const reload = async () => {
    try {
      const rows = await fetchJson<QuotaItem[]>("/quotas");
      list.replaceChildren();
      if (rows.length === 0) {
        list.append(el("p", { className: "field__hint" }, ["Квоты не заданы"]));
        return;
      }
      for (const q of rows) {
        const row = el("div", { className: `key-row${q.enabled ? "" : " key-row--off"}` });
        const quotaStr = q.upload_quota ? fmtBytes(q.upload_quota) : "∞";
        const pct = q.percent != null ? Math.min(100, q.percent) : 0;
        const bar = el("div", { className: "quota-bar" }, [
          el("div", {
            className: `quota-bar__fill${q.exceeded ? " quota-bar__fill--over" : ""}`,
            style: `width:${pct}%`,
          }),
        ]);
        const meta = el("div", { className: "key-row__meta quota-meta" }, [
          el("span", { className: "key-row__name" }, [
            q.label,
            q.exceeded ? el("span", { className: "audit-status audit-status--err quota-badge" }, ["лимит"]) : "",
          ]),
          el("span", { className: "key-row__sub" }, [
            `${fmtBytes(q.uploaded_total)} / ${quotaStr}${q.percent != null ? ` · ${q.percent}%` : ""}${
              q.paused_count ? ` · на паузе: ${q.paused_count}` : ""
            }`,
          ]),
          bar,
        ]);
        const toggle = el("button", { type: "button", className: "btn btn--sm" }, [
          q.enabled ? "Выключить" : "Включить",
        ]);
        toggle.addEventListener("click", async () => {
          try {
            await fetchJson("/quotas", {
              method: "POST",
              body: JSON.stringify({ label: q.label, upload_quota: q.upload_quota ?? 0, enabled: !q.enabled }),
            });
            await reload();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        const reset = el("button", { type: "button", className: "btn btn--sm" }, ["Сбросить"]);
        reset.addEventListener("click", async () => {
          if (!window.confirm(`Сбросить счётчик метки «${q.label}» и возобновить приостановленные раздачи?`)) return;
          try {
            const r = await fetchJson<{ resumed: number }>(`/quotas/${encodeURIComponent(q.label)}/reset`, {
              method: "POST",
            });
            showToast(`Счётчик сброшен, возобновлено: ${r.resumed}`);
            await reload();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        const del = el("button", { type: "button", className: "btn btn--sm btn--danger" }, ["Удалить"]);
        del.addEventListener("click", async () => {
          if (!window.confirm(`Удалить квоту метки «${q.label}»?`)) return;
          try {
            await fetchDelete(`/quotas/${encodeURIComponent(q.label)}`);
            await reload();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        row.append(meta, el("div", { className: "btn-row" }, [toggle, reset, del]));
        list.append(row);
      }
    } catch (e) {
      list.replaceChildren(el("p", { className: "field__hint" }, [e instanceof Error ? e.message : String(e)]));
    }
  };

  addBtn.addEventListener("click", async () => {
    const label = labelSelect.value;
    if (!label) {
      showToast("Выберите метку", true);
      return;
    }
    const gib = Number(quotaInput.value.trim());
    const bytes = Number.isFinite(gib) && gib > 0 ? Math.round(gib * GIB) : 0;
    addBtn.disabled = true;
    try {
      await fetchJson("/quotas", {
        method: "POST",
        body: JSON.stringify({ label, upload_quota: bytes, enabled: true }),
      });
      quotaInput.value = "";
      showToast(`Квота для «${label}» задана`);
      await reload();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      addBtn.disabled = false;
    }
  });

  head.append(refreshIconBtn(() => void reload()));
  void loadLabels();
  void reload();
  return panel;
}

function fmtSeeds(n: number | null | undefined): string {
  return n == null ? "—" : String(n);
}

const CHECK_LT = new Set(["checking", "checking_files", "checking_resume_data"]);

// Команда отправлена, движок ещё не подтвердил: бейдж «Пауза…»/«Запуск…»/«Проверка…».
// Снимается, как только статус стал ожидаемым, или по таймауту (тогда — реальный статус).
type PendingKind = "pause" | "resume" | "recheck";
const PENDING_TIMEOUT_MS = 30_000;
const pendingOps = new Map<number, { kind: PendingKind; until: number }>();

function markPending(ids: number | number[], kind: PendingKind): void {
  const until = Date.now() + PENDING_TIMEOUT_MS;
  for (const id of Array.isArray(ids) ? ids : [ids]) pendingOps.set(id, { kind, until });
}

function clearPending(ids: number | number[]): void {
  for (const id of Array.isArray(ids) ? ids : [ids]) pendingOps.delete(id);
}

function pendingConfirmed(kind: PendingKind, st: string): boolean {
  if (kind === "pause") return st === "paused";
  if (kind === "resume") return st !== "paused";
  return st === "checking" || st === "check_queued";
}

function isPendingStatus(st: string): boolean {
  return st.startsWith("pending_");
}

function effectiveStatus(t: TorrentOut | TorrentDetailOut): string {
  if (t.engine_online === false) return "engine_offline";
  const base = runtimeStatus(t);
  const p = pendingOps.get(t.id);
  if (!p) return base;
  if (Date.now() > p.until || pendingConfirmed(p.kind, base) || isMigrationStatus(base)) {
    pendingOps.delete(t.id);
    return base;
  }
  return `pending_${p.kind}`;
}

function runtimeStatus(t: TorrentOut | TorrentDetailOut): string {
  const rs = (t.runtime?.runtime_status || "").toLowerCase();
  const lt = (t.runtime?.lt_state || "").toLowerCase();
  const progress = t.runtime?.progress;
  if (t.status === "migrating") return "migrating";
  // Ждёт слот переноса: копия ещё не идёт, раздача работает как прежде.
  if (t.status === "migrate_queued") return "migrate_queued";
  if (rs === "paused" || t.status === "paused") return "paused";
  if (lt === "queued_for_checking" || t.status === "check_queued") return "check_queued";
  if (CHECK_LT.has(lt)) return "checking";
  if (lt === "seeding" || lt === "finished") return "seeding";
  if (progress != null && progress >= 0.999 && lt !== "downloading" && lt !== "downloading_metadata") {
    return "seeding";
  }
  if (lt === "downloading_metadata") return "downloading";
  return t.status;
}

function statusLabel(status: string, ltState?: string | null): string {
  if (ltState === "downloading_metadata") return "Метаданные";
  const map: Record<string, string> = {
    downloading: "Загрузка",
    checking: "В работе · проверка",
    check_queued: "Очередь · проверка",
    seeding: "Раздача",
    paused: "Пауза",
    queued: "В очереди",
    migrating: "В работе · перенос",
    migrate_queued: "Очередь · перенос",
    error: "Ошибка",
    engine_offline: "Движок недоступен",
    pending_pause: "Пауза…",
    pending_resume: "Запуск…",
    pending_recheck: "В работе · проверка…",
  };
  return map[status] ?? status;
}

function displayStatusLabel(t: TorrentOut | TorrentDetailOut): string {
  const st = effectiveStatus(t);
  if (t.runtime?.lt_state === "downloading_metadata") return "Метаданные";
  return statusLabel(st, t.runtime?.lt_state);
}

/** Перенос идёт или ждёт слот: пауза/старт/проверка недоступны, рантайм статус не меняет. */
function isMigrationStatus(status: string | null | undefined): boolean {
  return status === "migrating" || status === "migrate_queued";
}

function badgeClass(status: string): string {
  if (status === "seeding") return "badge badge--seeding";
  if (status === "paused") return "badge badge--paused";
  if (status === "queued") return "badge badge--queued";
  if (status === "checking") return "badge badge--checking";
  if (status === "check_queued") return "badge badge--queued";
  if (status === "migrating") return "badge badge--migrating";
  if (status === "migrate_queued") return "badge badge--queued";
  if (status === "engine_offline") return "badge badge--offline";
  if (status.startsWith("pending_")) return "badge badge--pending";
  return "badge badge--downloading";
}

function isActivelyDownloading(t: TorrentOut): boolean {
  const p = t.runtime?.progress ?? 0;
  if (p >= 0.999 && effectiveStatus(t) === "seeding") return false;
  const st = t.runtime?.lt_state ?? t.status;
  return (
    (effectiveStatus(t) === "downloading" || st === "downloading" || st === "downloading_metadata") &&
    p < 0.999
  );
}

function isHashing(t: TorrentOut): boolean {
  return effectiveStatus(t) === "checking";
}

function pickListPollMs(items: TorrentOut[]): number {
  if (document.hidden) return 0;
  if (items.length === 0) return POLL_MS.empty;
  if (items.some((t) => isActivelyDownloading(t) || isHashing(t))) return POLL_MS.active;
  return POLL_MS.idle;
}

function pickDetailPollMs(data: TorrentDetailOut): number {
  if (document.hidden) return 0;
  // При живом WS живые поля приходят пушем torrent:{id}; полную пересборку (пиры/файлы/трекеры)
  // оставляем редким бэкстопом — реже моргает и меньше нагрузка.
  if (wsAvailable()) return 10_000;
  if (isActivelyDownloading(data) || isHashing(data)) return POLL_MS.active;
  return POLL_MS.idle;
}

function formatTime(d: Date): string {
  return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function buildDetailsSpoiler(summary: string, inner: HTMLElement): HTMLDetailsElement {
  const d = el("details", { className: "details-block" }) as HTMLDetailsElement;
  d.append(el("summary", {}, [summary]), inner);
  return d;
}

type PeerFlagTone = "muted" | "accent" | "warn" | "success";

/** Имена как в libtorrent 2.0 peer_info: choked = МЫ его ограничили, remote_choked = ОН нас. */
const PEER_FLAG_META: Record<string, { label: string; title: string; tone: PeerFlagTone; hide?: boolean }> = {
  interesting: {
    label: "берём",
    title: "У него есть части, которых у нас нет — хотим качать",
    tone: "accent",
  },
  // we have choked this peer
  choked: {
    label: "очередь",
    title: "Он в очереди на отдачу. Новые куски не шлём; то, что уже ушло, ещё может качаться",
    tone: "warn",
  },
  remote_interested: {
    label: "просит",
    title: "Он хочет наши части",
    tone: "accent",
  },
  // the peer has choked us
  remote_choked: {
    label: "молчит",
    title: "Он почти ничего нам не шлёт. Мы ему при этом можем отдавать",
    tone: "warn",
  },
  supports_extensions: {
    label: "умеет",
    title: "Обычные возможности протокола, на скорость не влияет",
    tone: "muted",
    hide: true,
  },
  local_connection: {
    label: "сами",
    title: "Соединение открыли мы",
    tone: "muted",
  },
  handshake: {
    label: "связь",
    title: "Ещё знакомимся, обмен не начался",
    tone: "muted",
  },
  connecting: {
    label: "звонок",
    title: "Ещё подключаемся",
    tone: "muted",
  },
  on_parole: {
    label: "проверка",
    title: "Раньше вёл себя плохо — даём ещё шанс",
    tone: "warn",
  },
  seed: {
    label: "полный",
    title: "У него уже вся раздача",
    tone: "success",
  },
  optimistic_unchoke: {
    label: "проба",
    title: "Даём немного вне очереди — вдруг качает быстрее",
    tone: "accent",
  },
  snubbed: {
    label: "завис",
    title: "Давно должен был прислать куски и не присылает",
    tone: "warn",
  },
  upload_only: {
    label: "раздаёт",
    title: "Сам уже не качает, только отдаёт",
    tone: "success",
  },
  endgame_mode: {
    label: "добивка",
    title: "Осталось мало — докачиваем последние куски сразу с нескольких",
    tone: "muted",
  },
  holepunched: {
    label: "роутер",
    title: "Пробили соединение через роутер",
    tone: "muted",
  },
  utp_socket: {
    label: "щадящий",
    title: "Мягкий канал — меньше мешает обычному интернету",
    tone: "muted",
    hide: true,
  },
  ssl_socket: {
    label: "защита",
    title: "Соединение закрыто от посторонних",
    tone: "muted",
    hide: true,
  },
  rc4_encrypted: {
    label: "шифр",
    title: "Трафик шифруется",
    tone: "muted",
    hide: true,
  },
  plaintext_encrypted: {
    label: "шифр",
    title: "Есть защита от помех провайдера",
    tone: "muted",
    hide: true,
  },
};

const PEER_SOURCE_BITS: { bit: number; label: string; title: string }[] = [
  { bit: 1, label: "трекер", title: "Адрес пришёл с трекера" },
  { bit: 2, label: "сам", title: "Нашёлся сам, через DHT" },
  { bit: 4, label: "соседи", title: "Узнали от других пиров" },
  { bit: 8, label: "дом", title: "В домашней сети" },
  { bit: 16, label: "помнил", title: "Был в прошлый раз" },
  { bit: 32, label: "вошёл", title: "Он подключился сам" },
];

function fmtPeerClient(raw: string | null): string {
  if (!raw) return "—";
  let s = raw.trim();
  const m = /^b(['"])(.*)\1$/.exec(s);
  if (m) {
    s = m[2]
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => {
        const n = Number.parseInt(h, 16);
        return n >= 32 && n < 127 ? String.fromCharCode(n) : "";
      })
      .replace(/\\['"]/g, (ch) => ch.slice(1));
  }
  s = s.replace(/[\u0000-\u001f]/g, "").trim();
  return s || "—";
}

function fmtPeerSource(raw: string | null): { text: string; title: string } {
  if (!raw) return { text: "—", title: "" };
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { text: raw, title: "" };
  const hits = PEER_SOURCE_BITS.filter((s) => n & s.bit);
  if (!hits.length) return { text: raw, title: "" };
  return { text: hits.map((s) => s.label).join(" · "), title: hits.map((s) => s.title).join("\n") };
}

function peerFlagChips(raw: string | null, downBps = 0, upBps = 0): HTMLElement {
  const box = el("div", { className: "peer-flags" });
  if (!raw) {
    box.append("—");
    return box;
  }
  const names = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const hidden: string[] = [];
  const liveUp = upBps > 1024;
  const liveDown = downBps > 1024;
  for (const name of names) {
    const meta = PEER_FLAG_META[name];
    // Биты «ограничили» часто висят, пока ещё досылаются куски — не спорим со скоростью.
    if (name === "choked" && liveUp) {
      hidden.push("Он был в очереди, но отдача уже идёт");
      continue;
    }
    if (name === "remote_choked" && liveDown) {
      hidden.push("Он нас ограничивал, но сейчас качает нам");
      continue;
    }
    if ((name === "connecting" || name === "handshake") && (liveUp || liveDown)) {
      hidden.push(meta?.title ?? name);
      continue;
    }
    if (meta?.hide) {
      hidden.push(meta.title);
      continue;
    }
    const chip = el("span", { className: `peer-flag peer-flag--${meta?.tone ?? "muted"}` }, [meta?.label ?? name]);
    chip.title = meta?.title ?? name;
    box.append(chip);
  }
  if (hidden.length) {
    const more = el("span", { className: "peer-flag peer-flag--muted" }, ["···"]);
    more.title = hidden.join("\n");
    box.append(more);
  }
  if (!box.childNodes.length) box.append("—");
  return box;
}

function buildPeersSpoiler(peers: TorrentPeerOut[], torrentId: number): HTMLDetailsElement {
  const inner = el("div", { className: "details-block__content" });
  if (peers.length === 0) {
    inner.append(el("p", { className: "details-block__empty" }, ["Нет подключённых пиров"]));
    const empty = buildDetailsSpoiler("Пиры (0)", inner);
    applyDetailSpoilerState(empty, torrentId, "peers");
    return empty;
  }
  const table = el("table", { className: "peer-table" });
  const headRow = el("tr");
  for (const label of ["Адрес", "Клиент", "%", "↓", "↑", "Состояние", "Откуда"]) {
    headRow.append(el("th", {}, [label]));
  }
  const body = el("tbody");
  for (const p of peers) {
    const row = el("tr");
    const pct =
      p.progress === null || p.progress === undefined ? "—" : `${Math.round(p.progress * 1000) / 10}%`;
    const src = fmtPeerSource(p.source);
    const srcTd = el("td", { className: "peer-table__src" }, [src.text]);
    if (src.title) srcTd.title = src.title;
    row.append(
      el("td", { className: "peer-table__mono peer-table__addr" }, [p.endpoint || "—"]),
      el("td", {}, [fmtPeerClient(p.client)]),
      el("td", { className: "peer-table__num" }, [pct]),
      el("td", { className: "peer-table__num" }, [fmtRate(p.download_rate)]),
      el("td", { className: "peer-table__num" }, [fmtRate(p.upload_rate)]),
      el("td", { className: "peer-table__flags" }, [
        peerFlagChips(p.flags, p.download_rate ?? 0, p.upload_rate ?? 0),
      ]),
      srcTd,
    );
    body.append(row);
  }
  table.append(el("thead", {}, [headRow]), body);
  inner.append(table);
  const d = buildDetailsSpoiler(`Пиры (${peers.length})`, inner);
  applyDetailSpoilerState(d, torrentId, "peers");
  return d;
}

// —— Выбор маршрута скачивания: «Напрямую» / «Через RU-VDS» ——————————————
// Один кнопка «Скачать»; если релей включён — по клику всплывает меню в стиле
// выпадающих списков (.cselect-panel), иначе качаем сразу напрямую.
let closeDlChoice: (() => void) | null = null;

function downloadChoiceButton(
  label: (string | Node)[],
  className: string,
  relayEnabled: boolean,
  onPick: (viaRelay: boolean) => Promise<void>,
  title?: string,
): HTMLButtonElement {
  const btn = el("button", { type: "button", className, title: title ?? "" }, label) as HTMLButtonElement;
  const run = async (viaRelay: boolean) => {
    btn.disabled = true;
    try {
      await onPick(viaRelay);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      btn.disabled = false;
    }
  };
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!relayEnabled) {
      void run(false);
      return;
    }
    if (closeDlChoice) {
      closeDlChoice();
      return;
    }
    const panel = el("div", { className: "cselect-panel dl-choice", role: "menu" });
    const items: [string, string, boolean][] = [
      ["Напрямую", "с движка", false],
      ["Через RU-VDS", "С удаленного прокси сервера", true],
    ];
    for (const [name, hint, relay] of items) {
      const it = el("div", { className: "cselect-option dl-choice__item", role: "menuitem", tabindex: "0" }, [
        el("span", { className: "dl-choice__name" }, [name]),
        el("span", { className: "dl-choice__hint" }, [hint]),
      ]);
      const pick = () => {
        close();
        void run(relay);
      };
      it.addEventListener("mousedown", (e) => {
        e.preventDefault();
        pick();
      });
      it.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      });
      panel.append(it);
    }
    const r = btn.getBoundingClientRect();
    panel.style.minWidth = `${Math.max(r.width, 220)}px`;
    const below = window.innerHeight - r.bottom > 140;
    // Кнопка в правой половине (колонка «Скачать» в таблице) — меню по правому краю.
    if (r.left > window.innerWidth / 2) panel.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    else panel.style.left = `${r.left}px`;
    if (below) panel.style.top = `${r.bottom + 4}px`;
    else panel.style.bottom = `${window.innerHeight - r.top + 4}px`;
    document.body.append(panel);
    btn.classList.add("cselect-active");
    (panel.firstElementChild as HTMLElement | null)?.focus();
    const onDoc = (e: Event) => {
      if (!panel.contains(e.target as Node) && e.target !== btn) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        btn.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const list = Array.from(panel.children) as HTMLElement[];
        const i = list.indexOf(document.activeElement as HTMLElement);
        list[(i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
      }
    };
    function close() {
      panel.remove();
      btn.classList.remove("cselect-active");
      document.removeEventListener("mousedown", onDoc, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", close, true);
      closeDlChoice = null;
    }
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", close, true);
    closeDlChoice = close;
    openAnchorPanel(panel, below ? "top" : "bottom", null);
  });
  return btn;
}

function buildFilesSpoiler(
  files: TorrentFileOut[],
  torrentId: number,
  onChange: () => void,
  download?: DownloadFeatures,
): HTMLDetailsElement {
  const inner = el("div", { className: "details-block__content" });
  if (files.length === 0) {
    inner.append(el("p", { className: "details-block__empty" }, ["Список файлов недоступен (нет метаданных)"]));
    const empty = buildDetailsSpoiler("Файлы (0)", inner);
    applyDetailSpoilerState(empty, torrentId, "files");
    return empty;
  }
  const showDl = Boolean(canWrite() && download?.enabled);
  const table = el("table", { className: "peer-table file-table" });
  const headRow = el("tr");
  const labels = ["Файл", "Размер", "%", "Приоритет"];
  if (showDl) labels.push("Скачать");
  for (const label of labels) headRow.append(el("th", {}, [label]));
  const body = el("tbody");
  for (const f of files) {
    const row = el("tr");
    const pct = `${Math.round((f.progress ?? 0) * 1000) / 10}%`;
    const select = el("select", { className: "file-prio" }) as HTMLSelectElement;
    for (const opt of FILE_PRIORITY_OPTIONS) {
      const o = el("option", { value: String(opt.value) }, [opt.label]) as HTMLOptionElement;
      if (opt.value === f.priority || (opt.value === 4 && f.priority > 0 && f.priority !== 1 && f.priority !== 7))
        o.selected = true;
      select.append(o);
    }
    select.addEventListener("change", async () => {
      select.disabled = true;
      try {
        await fetchJson(`/torrents/${torrentId}/files/priorities`, {
          method: "POST",
          body: JSON.stringify({ priorities: { [f.index]: Number(select.value) } }),
        });
        showToast("Приоритет обновлён");
        onChange();
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
        select.disabled = false;
      }
    });
    row.append(
      el("td", { className: "file-table__name" }, [f.path]),
      el("td", { className: "peer-table__num" }, [fmtBytes(f.size)]),
      el("td", { className: "peer-table__num" }, [pct]),
      el("td", {}, [select]),
    );
    if (showDl) {
      const ready = fileIsComplete(f.progress);
      const dlBtn = downloadChoiceButton(
        ["Скачать"],
        "btn btn--sm",
        Boolean(download?.relay_enabled),
        (via) => startFileDownload({ fetchJson, showToast }, torrentId, f.path, via),
      );
      dlBtn.disabled = !ready;
      if (!ready) dlBtn.title = "файл ещё качается";
      const cellKids: (string | Node)[] = [dlBtn];
      row.append(
        el("td", { className: "file-table__dl" }, [
          el("div", { className: "file-table__dl-btns" }, cellKids),
        ]),
      );
    }
    body.append(row);
  }
  table.append(el("thead", {}, [headRow]), body);
  inner.append(table);
  const d = buildDetailsSpoiler(`Файлы (${files.length})`, inner);
  applyDetailSpoilerState(d, torrentId, "files");
  return d;
}

function buildTrackersSpoiler(
  trackers: TorrentTrackerOut[],
  torrentId: number,
  onReannounce: () => void,
): HTMLDetailsElement {
  const inner = el("div", { className: "details-block__content" });
  const announceRow = el("div", { className: "btn-row" });
  const annBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Переанонсировать"]);
  annBtn.addEventListener("click", async () => {
    annBtn.disabled = true;
    try {
      await postAction(`/torrents/${torrentId}/reannounce`);
      showToast("Переанонс отправлен");
      onReannounce();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      annBtn.disabled = false;
    }
  });
  announceRow.append(annBtn);

  const addRow = el("div", { className: "tracker-add-row" });
  const urlInput = el("input", {
    type: "url",
    placeholder: "https://tracker.example/announce",
  }) as HTMLInputElement;
  const addBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Добавить"]);
  addBtn.addEventListener("click", async () => {
    const url = urlInput.value.trim();
    if (!url) return;
    addBtn.disabled = true;
    try {
      await fetchJson(`/torrents/${torrentId}/trackers`, {
        method: "POST",
        body: JSON.stringify({ url }),
      });
      urlInput.value = "";
      showToast("Трекер добавлен");
      onReannounce();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      addBtn.disabled = false;
    }
  });
  addRow.append(urlInput, addBtn);
  inner.append(announceRow, addRow);

  if (trackers.length === 0) {
    inner.append(el("p", { className: "details-block__empty" }, ["Нет трекеров"]));
  } else {
    const table = el("table", { className: "peer-table" });
    const headRow = el("tr");
    for (const label of ["Трекер", "Сообщение", "Пиры", "✓", ""]) headRow.append(el("th", {}, [label]));
    const body = el("tbody");
    for (const t of trackers) {
      const row = el("tr");
      const delBtn = el("button", { type: "button", className: "btn btn--sm btn--danger" }, ["×"]);
      delBtn.addEventListener("click", async () => {
        delBtn.disabled = true;
        try {
          await fetchJson(`/torrents/${torrentId}/trackers?url=${encodeURIComponent(t.url)}`, {
            method: "DELETE",
          });
          showToast("Трекер удалён");
          onReannounce();
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e), true);
          delBtn.disabled = false;
        }
      });
      row.append(
        el("td", { className: "peer-table__mono" }, [t.url]),
        el("td", { className: t.message ? "peer-table__msg" : "", title: t.message || "" }, [t.message || "—"]),
        el("td", { className: "peer-table__num" }, [String(t.num_peers)]),
        el("td", { className: "peer-table__num" }, [t.verified ? "✓" : "—"]),
        el("td", {}, [delBtn]),
      );
      body.append(row);
    }
    table.append(el("thead", {}, [headRow]), body);
    inner.append(table);
  }
  const d = buildDetailsSpoiler(`Трекеры (${trackers.length})`, inner);
  applyDetailSpoilerState(d, torrentId, "trackers");
  return d;
}

type MigrateStatusOut = {
  id: number;
  active: boolean;
  resumable?: boolean;
  attempts?: number;
  transport?: string | null;
  phase: string;
  progress: number | null;
  copied?: number | null;
  total?: number | null;
  speed?: number | null;
  eta?: number | null;
  message?: string | null;
  queued?: boolean;
  queue_position?: number | null;
  source_engine_id?: string | null;
  target_engine_id?: string | null;
};

const MIGRATE_PHASE_LABELS: Record<string, string> = {
  preparing: "Подготовка…",
  queued: "В очереди…",
  copying: "Копирование файлов",
  checking: "Проверка хэша",
  finalizing: "Завершение…",
  migrating: "Перенос…",
  done: "Готово",
  error: "Ошибка переноса",
};

function buildMigrateProgress(data: TorrentDetailOut, onDone: () => void): HTMLElement {
  const wrap = el("div", { className: "migrate-progress migrate-progress--indeterminate" });
  // Флаг «перенос ещё живёт»: loadDetail не пересобирает деталь, пока он "1", иначе на фазе
  // finalizing (статус в БД уже seeding) панель перерисовалась бы и вместо завершения показала
  // селектор движка. Снимаем флаг только когда виджет реально закончил (active=false).
  wrap.dataset.active = "1";
  const label = el("div", { className: "migrate-progress__label" }, ["Подготовка…"]);
  const track = el("div", { className: "progress" });
  const fill = el("div", { className: "progress__bar" });
  track.append(fill);
  wrap.append(label, track);

  let timer = 0;
  let wsOff: (() => void) | null = null;
  let finished = false;
  let lastSpeed: number | null = null;  // грэйс: держим последнюю скорость при кратком провале до 0
  let lastWsMs = 0;  // время последнего WS-пуша: пока свежий — частый поллинг-бэкстоп отступает
  const stop = () => {
    if (timer) window.clearInterval(timer);
    timer = 0;
    if (wsOff) {
      wsOff();
      wsOff = null;
    }
  };
  // Отрисовка одного снимка прогресса (общая для WS-пуша и поллинга-страховки).
  const render = (s: MigrateStatusOut) => {
    const phase = s.phase || "migrating";
    const pct = typeof s.progress === "number" ? Math.round(s.progress * 100) : null;
    let text = MIGRATE_PHASE_LABELS[phase] ?? phase;
    if (phase === "queued") {
      // Ждёт слот: место в очереди и куда переносим, без транспорта и процентов.
      text = "Очередь · перенос";
      if (s.queue_position) text += ` · №${s.queue_position}`;
      if (s.target_engine_id) text += ` → ${s.target_engine_id}`;
    }
    const tname: Record<string, string> = { media: "общий /media", http: "через оркестратор", direct: "напрямую" };
    if (s.transport && phase !== "error" && phase !== "done" && phase !== "queued") text += ` · ${tname[s.transport] ?? s.transport}`;
    if (pct != null && (phase === "copying" || phase === "checking")) text += ` · ${pct}%`;
    if (phase === "copying" && s.total) text += `  (${fmtBytes(s.copied)} / ${fmtBytes(s.total)})`;
    // Скорость: при копировании держим последнее значение, если в текущем снимке её нет (краткий
    // провал до 0 на стороне движка), чтобы строка не мигала; сбрасываем при смене фазы.
    if (phase === "copying") {
      const cur = typeof s.speed === "number" && s.speed > 0 ? s.speed : null;
      if (cur != null) lastSpeed = cur;
      const shown = cur ?? lastSpeed;
      if (shown) text += ` · ${fmtBytes(shown)}/с`;
    } else {
      lastSpeed = null;
    }
    if (phase === "copying" && s.eta) text += ` · ост. ${fmtEta(s.eta)}`;
    if (phase === "error" && s.message) text += ` — ${s.message}`;
    label.textContent = text;
    const indeterminate = pct == null && phase !== "error" && phase !== "done";
    wrap.classList.toggle("migrate-progress--indeterminate", indeterminate);
    wrap.classList.toggle("migrate-progress--error", phase === "error");
    fill.style.width = pct != null ? `${pct}%` : "100%";
    if (s.active === false && !finished) {
      finished = true;
      wrap.dataset.active = "0";  // разрешаем loadDetail пересобрать деталь после завершения
      stop();
      window.setTimeout(() => onDone(), 1000);
    }
  };
  const tick = async () => {
    if (!document.body.contains(wrap)) {
      stop();
      return;
    }
    // Пропускаем тик, если только что пришёл WS-пуш — тогда WS остаётся основным источником,
    // а частый поллинг служит гарантией обновления (3×), если WS-канал молчит.
    if (Date.now() - lastWsMs < 800) return;
    try {
      render(await fetchJson<MigrateStatusOut>(`/torrents/${data.id}/migrate-status`));
    } catch {
      // транзиентная ошибка опроса — попробуем на следующем тике
    }
  };
  // WS (Фаза 7): мгновенные пуши прогресса. Поллинг ниже — частый бэкстоп (≈3×/с), который
  // сам отступает, пока WS свежий, и подхватывает, если пуши не доходят.
  wsOff = wsSubscribe(`migrate:${data.id}`, (msg) => {
    lastWsMs = Date.now();
    if (!document.body.contains(wrap)) {
      stop();
      return;
    }
    render(msg.data as MigrateStatusOut);
  });
  void tick();
  timer = window.setInterval(() => void tick(), 333);
  return wrap;
}

function buildResumableRow(
  data: TorrentDetailOut,
  status: MigrateStatusOut,
  onChanged: () => void,
): HTMLElement {
  const wrap = el("div", { className: "migrate-row migrate-row--resumable" });
  const pct = typeof status.progress === "number" ? ` (${Math.round(status.progress * 100)}%)` : "";
  const attempts = status.attempts ? ` · попыток: ${status.attempts}` : "";
  const msg = status.message ? `: ${status.message}` : "";
  const resumeBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Возобновить"]);
  const cancelBtn = el("button", { type: "button", className: "btn btn--sm btn--danger" }, ["Отменить"]);
  resumeBtn.addEventListener("click", async () => {
    resumeBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      await postAction(`/torrents/${data.id}/migrate/resume`);
      showToast("Перенос возобновлён");
      onChanged();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
      resumeBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  });
  cancelBtn.addEventListener("click", async () => {
    if (!window.confirm("Отменить перенос и удалить частичную копию на целевом движке?")) return;
    resumeBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      await postAction(`/torrents/${data.id}/migrate/cancel`);
      showToast("Перенос отменён");
      onChanged();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
      resumeBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  });
  wrap.append(
    el("span", { className: "migrate-row__label migrate-row__label--warn" }, [
      `Перенос прерван${pct}${attempts}${msg}`,
    ]),
    el("div", { className: "btn-row" }, [resumeBtn, cancelBtn]),
  );
  return wrap;
}

type MigrationTarget = Pick<EngineOut, "id" | "disk_free" | "online"> & { stale?: boolean };

function bindMigrationTargets(select: HTMLSelectElement, btn: HTMLButtonElement, source?: string) {
  let busy = false;
  let loading = false;
  let revision = 0;
  const placeholder = source ? "Выберите целевой движок…" : "Перенести на…";
  const sync = () => {
    select.disabled = busy;
    btn.disabled = busy || !select.value || !!select.selectedOptions[0]?.disabled;
  };
  const render = (rows: MigrationTarget[], empty = "Нет других движков") => {
    if (busy) return;
    revision++;
    const targets = rows.filter((e) => e.id !== source)
      .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const current = select.value;
    const options = [new Option(targets.length ? placeholder : empty, "")];
    for (const e of targets) {
      // При округлении до десятых ТБ разница в десятки ГБ не видна.
      const size = e.disk_free != null && e.disk_free >= 1024 ** 4
        ? (e.disk_free / 1024 ** 4).toFixed(3) + " TB"
        : fmtBytes(e.disk_free);
      const free = e.disk_free == null || e.stale ? "место неизв." : "своб. " + size;
      const status = e.online === false ? " — офлайн" : e.stale ? " — устарело" : "";
      const option = new Option(e.id + " · " + free + status, e.id);
      option.disabled = e.online === false || !!e.stale;
      options.push(option);
    }
    if (options.length !== select.length || options.some((o, i) => {
      const prev = select.options[i];
      return prev.value !== o.value || prev.text !== o.text || prev.disabled !== o.disabled;
    })) {
      select.replaceChildren(...options);
      select.value = options.some((o) => o.value === current && !o.disabled) ? current : "";
      select.dispatchEvent(new Event("cselect-sync"));
    }
    sync();
  };
  const refresh = async () => {
    if (busy || loading) return;
    loading = true;
    const started = revision;
    try {
      const rows = await fetchJson<EngineOut[]>("/engines", { cache: "no-store", signal: AbortSignal.timeout(12000) });
      if (revision === started) render(rows);
    } catch {
      if (revision === started) render([], "Движки недоступны — повторить");
    } finally {
      loading = false;
    }
  };
  select.addEventListener("change", sync);
  select.addEventListener("pointerdown", () => void refresh());
  select.addEventListener("keydown", (ev) => {
    if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(ev.key)) void refresh();
  });
  return {
    refresh,
    update(stats: Record<string, EngineSessionStats>) {
      render(Object.entries(stats).map(([id, s]) => ({
        id, disk_free: s.disk_free, online: !s.error, stale: s.stale,
      })));
    },
    setBusy(value: boolean) {
      busy = value;
      revision++;
      sync();
    },
  };
}

function buildMigrateRow(data: TorrentDetailOut, onStarted: () => void): HTMLElement {
  if (isMigrationStatus(data.status)) return buildMigrateProgress(data, onStarted);
  const host = el("div", { className: "migrate-host" });
  // Если есть прерванный перенос — предложить возобновить/отменить вместо выбора движка.
  void (async () => {
    try {
      const s = await fetchJson<MigrateStatusOut>(`/torrents/${data.id}/migrate-status`);
      if (s.resumable && document.body.contains(host)) {
        host.replaceChildren(buildResumableRow(data, s, onStarted));
      }
    } catch {
      // нет джоба/ошибка — оставляем обычный выбор движка
    }
  })();
  const wrap = el("div", { className: "migrate-row" });
  const select = el("select", { className: "select" }) as HTMLSelectElement;
  select.append(el("option", { value: "" }, ["Загрузка движков…"]));
  const btn = el("button", { type: "button", className: "btn btn--sm" }, ["Перенести"]) as HTMLButtonElement;
  btn.disabled = true;

  const targets = bindMigrationTargets(select, btn, data.engine_id);
  void targets.refresh();

  btn.addEventListener("click", async () => {
    const target = select.value;
    if (!target) return;
    targets.setBusy(true);
    try {
      await postAction(`/torrents/${data.id}/migrate?engine_id=${encodeURIComponent(target)}`);
      showToast(`Перенос на ${target} запущен`);
      onStarted();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
      targets.setBusy(false);
    }
  });

  wrap.append(
    el("span", { className: "migrate-row__label" }, [`Движок: ${data.engine_id}`]),
    select,
    btn,
  );
  host.append(wrap);
  return host;
}

function buildLimitsForm(data: TorrentDetailOut, onApplied: () => void): HTMLElement {
  const wrap = el("div", { className: "limits-form" });
  const toKb = (v: number | null | undefined) => (v && v > 0 ? String(Math.round(v / 1024)) : "");
  const dlInput = el("input", {
    type: "number",
    min: "0",
    placeholder: "∞",
    value: toKb(data.runtime?.download_limit),
  }) as HTMLInputElement;
  const ulInput = el("input", {
    type: "number",
    min: "0",
    placeholder: "∞",
    value: toKb(data.runtime?.upload_limit),
  }) as HTMLInputElement;
  const applyBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Применить лимиты"]);
  applyBtn.addEventListener("click", async () => {
    applyBtn.disabled = true;
    const parse = (s: string): number => {
      const n = Number(s.trim());
      return Number.isFinite(n) && n > 0 ? Math.round(n * 1024) : 0;
    };
    try {
      await fetchJson(`/torrents/${data.id}/limits`, {
        method: "POST",
        body: JSON.stringify({ download_limit: parse(dlInput.value), upload_limit: parse(ulInput.value) }),
      });
      showToast("Лимиты применены");
      onApplied();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      applyBtn.disabled = false;
    }
  });
  wrap.append(
    el("label", { className: "limits-form__field" }, ["↓ КБ/с", dlInput]),
    el("label", { className: "limits-form__field" }, ["↑ КБ/с", ulInput]),
    applyBtn,
  );
  return wrap;
}

function buildPrivateRow(data: TorrentDetailOut, onApplied: () => void): HTMLElement {
  const wrap = el("div", { className: "private-form" });
  const on = data.runtime?.private === true;
  const status = el("span", { className: `private-state${on ? " private-state--on" : ""}` }, [
    on ? "Приватный: DHT/PEX/LSD выключены" : "Публичный: DHT/PEX/LSD включены",
  ]);
  const hint = el("p", { className: "field__hint" }, [
    "Для приватных трекеров (passkey) держите режим включённым — иначе libtorrent тянет мусорные пиры из DHT.",
  ]);
  const toggleBtn = el("button", { type: "button", className: "btn btn--sm" }, [
    on ? "Выключить приватный режим" : "Включить приватный режим",
  ]);
  const autoBtn = el("button", { type: "button", className: "btn btn--sm btn--ghost" }, ["Авто"]);
  const apply = async (enabled: boolean | null) => {
    toggleBtn.disabled = true;
    autoBtn.disabled = true;
    try {
      await fetchJson(`/torrents/${data.id}/private`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      showToast("Приватный режим обновлён");
      onApplied();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
      toggleBtn.disabled = false;
      autoBtn.disabled = false;
    }
  };
  toggleBtn.addEventListener("click", () => void apply(!on));
  autoBtn.addEventListener("click", () => void apply(null));
  wrap.append(status, el("div", { className: "private-form__row" }, [toggleBtn, autoBtn]), hint);
  return wrap;
}

function showDeleteTorrentDialog(torrent: { id: number; display_name?: string }): Promise<DeleteTorrentChoice> {
  return new Promise((resolve) => {
    const overlay = el("div", { className: "modal-overlay" });
    let dismiss: () => Promise<void> = async () => {
      overlay.remove();
    };
    const title = torrent.display_name?.trim() || `торрент #${torrent.id}`;
    const dialog = el("div", {
      className: "modal-dialog",
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": "delete-dialog-title",
    });
    dialog.append(
      el("h2", { id: "delete-dialog-title", className: "modal-title" }, ["Удалить торрент?"]),
      el("p", { className: "modal-text" }, [`«${title}»`]),
      (() => {
        const actions = el("div", { className: "modal-actions" });
        const cancelBtn = el("button", { type: "button", className: "btn btn--ghost" }, ["Отмена"]);
        const keepBtn = el("button", { type: "button", className: "btn" }, ["Только из списка"]);
        const allBtn = el("button", { type: "button", className: "btn btn--danger" }, [
          "И файлы с диска",
        ]);
        const finish = (c: DeleteTorrentChoice) => {
          document.removeEventListener("keydown", onKey);
          void dismiss().then(() => resolve(c));
        };
        cancelBtn.addEventListener("click", () => finish("cancel"));
        keepBtn.addEventListener("click", () => finish("torrent_only"));
        allBtn.addEventListener("click", () => finish("torrent_and_files"));
        overlay.addEventListener("click", (ev) => {
          if (ev.target === overlay) finish("cancel");
        });
        const onKey = (ev: KeyboardEvent) => {
          if (ev.key === "Escape") finish("cancel");
        };
        document.addEventListener("keydown", onKey);
        actions.append(cancelBtn, keepBtn, allBtn);
        keepBtn.focus();
        return actions;
      })(),
    );
    overlay.append(dialog);
    dismiss = presentModal(overlay);
  });
}

async function deleteTorrentWithDialog(
  torrent: { id: number; display_name?: string },
  onDone: () => void | Promise<void>,
): Promise<void> {
  const choice = await showDeleteTorrentDialog(torrent);
  if (choice === "cancel") return;
  try {
    await fetchDelete(`/torrents/${torrent.id}`, choice === "torrent_and_files");
    showToast("Торрент удалён");
    await onDone();
  } catch (e) {
    showToast(e instanceof Error ? e.message : String(e), true);
  }
}

function renderTorrentCard(
  t: TorrentOut,
  onChange: () => void,
  onSelectToggle: (id: number, checked: boolean) => void,
): HTMLElement {
  const progress = t.runtime?.progress ?? 0;
  const pct = Math.round(progress * 1000) / 10;
  const card = el("li", { className: "torrent-card" });
  const checkbox = el("input", { type: "checkbox", className: "torrent-card__check" }) as HTMLInputElement;
  checkbox.checked = selectedIds.has(t.id);
  checkbox.addEventListener("change", () => onSelectToggle(t.id, checkbox.checked));
  const title = el(
    "h3",
    { className: "torrent-card__title" },
    [
      (() => {
        const fullName = t.display_name || `Торрент #${t.id}`;
        const shownName = fullName.replace(/\.torrent$/i, "") || fullName;
        const a = el("a", { href: `/torrent/${t.id}`, title: fullName }, [shownName]);
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          setHashDetail(t.id);
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        return a;
      })(),
    ],
  );
  const st = effectiveStatus(t);
  const badge = el("span", { className: badgeClass(st) }, [displayStatusLabel(t)]);
  const labelBadge =
    t.label && t.label.trim()
      ? el("span", { className: "badge badge--label" }, [t.label])
      : null;
  const bar = el("div", { className: "progress" });
  const barInner = el("div", {
    className: `progress__bar${pct >= 100 ? " progress__bar--complete" : ""}`,
    style: `width:${pct}%`,
    role: "progressbar",
    "aria-valuenow": String(pct),
    "aria-valuemin": "0",
    "aria-valuemax": "100",
  });
  bar.append(barInner);
  const stats = el("div", { className: "torrent-card__stats" });
  const sizeStr = t.runtime?.size ? fmtBytes(t.runtime.size) : null;
  stats.append(
    el("span", { className: "torrent-card__stat" }, [
      `${fmtPercent(t.runtime?.progress)}${sizeStr ? ` · ${sizeStr}` : ""}`,
    ]),
    el("span", { className: "torrent-card__stat" }, [
      el("strong", {}, [`↑ ${fmtRate(t.runtime?.upload_rate)}`]),
    ]),
    el("span", { className: "torrent-card__stat" }, [
      `${fmtSeeds(t.runtime?.num_seeds)}↑/${fmtSeeds(t.runtime?.num_leechers)}`,
    ]),
  );
  const act = (
    kind: "pause" | "play" | "trash",
    label: string,
    extraClass: string,
  ): HTMLButtonElement =>
    el(
      "button",
      {
        type: "button",
        className: `btn btn--sm torrent-card__act${extraClass}`,
        title: label,
        "aria-label": label,
      },
      [icon(kind), el("span", { className: "torrent-card__act-label" }, [label])],
    ) as HTMLButtonElement;
  const actions = el("div", { className: "btn-row torrent-card__acts" });
  const pauseBtn = act("pause", "Пауза", "");
  const resumeBtn = act("play", "Старт", " btn--primary");
  const delBtn = act("trash", "Удалить", " torrent-card__act--danger");
  pauseBtn.addEventListener("click", async () => {
    try {
      markPending(t.id, "pause");
      await fetchJson(`/torrents/${t.id}/pause`, { method: "POST" });
      await onChange();
    } catch (e) {
      clearPending(t.id);
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  });
  resumeBtn.addEventListener("click", async () => {
    try {
      markPending(t.id, "resume");
      await fetchJson(`/torrents/${t.id}/resume`, { method: "POST" });
      await onChange();
    } catch (e) {
      clearPending(t.id);
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  });
  delBtn.addEventListener("click", () => {
    void deleteTorrentWithDialog({ id: t.id, display_name: t.display_name }, onChange);
  });
  if (isMigrationStatus(t.status)) {
    pauseBtn.disabled = true;
    resumeBtn.disabled = true;
    if (t.status === "migrating") delBtn.disabled = true;
  } else if (t.status === "paused") pauseBtn.disabled = true;
  else resumeBtn.disabled = true;
  actions.append(pauseBtn, resumeBtn, delBtn);
  const badges = el("div", { className: "torrent-card__badges" }, [badge]);
  if (labelBadge) badges.append(labelBadge);

  if (listDensity === "mini") {
    card.classList.add("torrent-card--row");
    const pctEl = el("div", { className: "torrent-card__pct" }, [
      `${pct % 1 === 0 ? String(pct) : pct.toFixed(1)}%`,
    ]);
    const upEl = el("div", { className: "torrent-card__up", title: "Отдача" }, [
      `↑ ${fmtRate(t.runtime?.upload_rate)}`,
    ]);
    const leadKids: (string | Node)[] = [];
    if (canWrite()) leadKids.push(checkbox);
    leadKids.push(title, pctEl, upEl, badge);
    if (canWrite()) leadKids.push(attachCardMore(card, pauseBtn, resumeBtn, delBtn, t.label));
    card.append(el("div", { className: "torrent-card__lead" }, leadKids));
    return card;
  }

  if (listDensity === "comfortable") {
    card.classList.add("torrent-card--pct");
    const pctEl = el("div", { className: "torrent-card__pct" }, [
      pct % 1 === 0 ? String(pct) : pct.toFixed(1),
      el("span", { className: "torrent-card__pct-unit" }, ["%"]),
    ]);
    const subParts = [displayStatusLabel(t)];
    if (t.label?.trim()) subParts.push(t.label.trim());
    const sub = el("div", { className: "torrent-card__sub" }, [subParts.join(" · ")]);
    const upEl = el("div", { className: "torrent-card__up", title: "Отдача" }, [
      el("span", { className: "torrent-card__up-mark" }, ["↑"]),
      el("span", { className: "torrent-card__up-val" }, [fmtRate(t.runtime?.upload_rate)]),
    ]);
    const main = el("div", { className: "torrent-card__main" }, [title, sub]);
    const leadKids: (string | Node)[] = [];
    if (canWrite()) leadKids.push(checkbox);
    leadKids.push(pctEl, upEl, main);
    if (canWrite()) leadKids.push(attachCardMore(card, pauseBtn, resumeBtn, delBtn));
    card.append(el("div", { className: "torrent-card__lead" }, leadKids));
    return card;
  }

  const titleRow = el(
    "div",
    { className: "torrent-card__title-row" },
    canWrite() ? [checkbox, title] : [title],
  );
  card.append(titleRow, badges, bar, stats);
  if (canWrite()) card.append(actions);
  return card;
}

type TableColumn = {
  key: string;
  label: string;
  sort?: ListSort;
  num?: boolean;
  cell: (t: TorrentOut) => Node | string;
};

function tableColumns(): TableColumn[] {
  return [
    {
      key: "name",
      label: "Имя",
      sort: "name",
      cell: (t) => {
        const fullName = t.display_name || `Торрент #${t.id}`;
        const shownName = fullName.replace(/\.torrent$/i, "") || fullName;
        const a = el("a", { href: `/torrent/${t.id}`, title: fullName }, [shownName]);
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          setHashDetail(t.id);
          window.dispatchEvent(new HashChangeEvent("hashchange"));
        });
        return a;
      },
    },
    {
      key: "status",
      label: "Статус",
      sort: "status",
      cell: (t) => {
        const st = effectiveStatus(t);
        const badge = el("span", { className: badgeClass(st) }, [displayStatusLabel(t)]);
        const rate = checkRateText(st, t.runtime?.check_rate);
        if (!rate) return badge;
        return el("span", { className: "ttable__status" }, [
          badge,
          el("span", { className: "ttable__check-rate", title: "Скорость проверки" }, [rate]),
        ]);
      },
    },
    { key: "size", label: "Размер", sort: "size", num: true, cell: (t) => fmtBytes(t.runtime?.size) },
    {
      key: "progress",
      label: "Готово",
      sort: "progress",
      cell: (t) => {
        const pct = Math.max(0, Math.min(100, (t.runtime?.progress ?? 0) * 100));
        const wrap = el("div", { className: "ttable__progress" });
        const bar = el("div", { className: "progress" });
        bar.append(
          el("div", {
            className: `progress__bar${pct >= 99.95 ? " progress__bar--complete" : ""}`,
            style: `width:${pct}%`,
          }),
        );
        wrap.append(bar, el("span", { className: "ttable__progress-val" }, [`${pct.toFixed(0)}%`]));
        return wrap;
      },
    },
    { key: "uploaded", label: "Отдано", sort: "uploaded", num: true, cell: (t) => fmtBytes(t.runtime?.total_uploaded) },
    { key: "down", label: "↓", sort: "down", num: true, cell: (t) => fmtRate(t.runtime?.download_rate) },
    { key: "up", label: "↑", sort: "up", num: true, cell: (t) => fmtRate(t.runtime?.upload_rate) },
    { key: "seeds", label: "Сиды", sort: "seeds", num: true, cell: (t) => fmtSeeds(t.runtime?.num_seeds) },
    { key: "peers", label: "Пиры", sort: "peers", num: true, cell: (t) => fmtSeeds(t.runtime?.num_leechers) },
    { key: "added", label: "Добавлен", sort: "added", cell: (t) => fmtAddedCell(t.created_at) },
    { key: "engine", label: "Движок", sort: "engine", cell: (t) => (t.engine_id && t.engine_id.trim() ? t.engine_id : "—") },
    { key: "label", label: "Метка", sort: "label", cell: (t) => (t.label && t.label.trim() ? t.label : "—") },
  ];
}

function sortByHeader(sort: ListSort): void {
  if (listSort === sort) return;
  listSort = sort;
  lsSet("ui.sort", listSort);
  const sel = document.querySelector<HTMLSelectElement>("select.sort-select");
  if (sel && sel.value !== sort) {
    sel.value = sort;
    fitSelectToSelected(sel);
  }
  listPage = 0;
  listReload?.();
}

function renderTorrentTable(
  items: TorrentOut[],
  onChange: () => void,
  onSelectToggle: (id: number, checked: boolean) => void,
): HTMLElement {
  const cols = tableColumns();
  const writable = canWrite();
  const checks: HTMLInputElement[] = [];

  const headCells: HTMLElement[] = [];
  if (writable) {
    const selectAll = el("input", { type: "checkbox" }) as HTMLInputElement;
    selectAll.addEventListener("change", () => {
      for (const cb of checks) {
        if (cb.checked !== selectAll.checked) {
          cb.checked = selectAll.checked;
          onSelectToggle(Number(cb.dataset.id), cb.checked);
        }
      }
    });
    headCells.push(el("th", { className: "ttable__check" }, [selectAll]));
  }
  for (const c of cols) {
    const cls = `${c.num ? "ttable__num" : ""}${c.sort ? " ttable__sortable" : ""}`.trim();
    const th = el("th", cls ? { className: cls } : {});
    if (c.sort) {
      const active = listSort === c.sort;
      th.append(c.label);
      if (active) th.append(el("span", { className: "ttable__sort-ind" }, ["▼"]));
      th.addEventListener("click", () => sortByHeader(c.sort as ListSort));
      th.title = "Сортировать";
    } else {
      th.append(c.label);
    }
    headCells.push(th);
  }
  if (writable) headCells.push(el("th", { className: "ttable__actions-h" }, [""]));

  const thead = el("thead", {}, [el("tr", {}, headCells)]);
  const tbody = el("tbody");

  for (const t of items) {
    const cells: HTMLElement[] = [];
    if (writable) {
      const cb = el("input", { type: "checkbox" }) as HTMLInputElement;
      cb.dataset.id = String(t.id);
      cb.checked = selectedIds.has(t.id);
      cb.addEventListener("change", () => onSelectToggle(t.id, cb.checked));
      checks.push(cb);
      cells.push(el("td", { className: "ttable__check" }, [cb]));
    }
    for (const c of cols) {
      const td = el("td", c.num ? { className: "ttable__num" } : {});
      if (c.key === "name") td.classList.add("ttable__name");
      td.append(c.cell(t));
      cells.push(td);
    }
    if (writable) {
      const isPaused = t.status === "paused";
      const isMigrating = isMigrationStatus(t.status);
      const toggleProps: Record<string, string> = {
        type: "button",
        className: "btn btn--ghost btn--xs",
        title: isMigrating ? "Идёт перенос" : isPaused ? "Старт" : "Пауза",
      };
      if (isMigrating) toggleProps.disabled = "";
      const toggle = el("button", toggleProps, [isPaused ? "▶" : "⏸"]);
      toggle.addEventListener("click", async () => {
        try {
          markPending(t.id, isPaused ? "resume" : "pause");
          await fetchJson(`/torrents/${t.id}/${isPaused ? "resume" : "pause"}`, { method: "POST" });
          await onChange();
        } catch (e) {
          clearPending(t.id);
          showToast(e instanceof Error ? e.message : String(e), true);
        }
      });
      const del = el("button", {
        type: "button",
        className: "btn btn--ghost btn--xs btn--danger-ghost",
        title: "Удалить",
      }, ["🗑"]);
      del.addEventListener("click", () => {
        void deleteTorrentWithDialog({ id: t.id, display_name: t.display_name }, onChange);
      });
      cells.push(el("td", { className: "ttable__actions" }, [toggle, del]));
    }
    tbody.append(el("tr", {}, cells));
  }

  const table = el("table", { className: "ttable" }, [thead, tbody]);
  return el("div", { className: "ttable-wrap" }, [table]);
}

function updateLiveMeta(metaEl: HTMLElement, items: TorrentOut[]): void {
  const active = items.some(isActivelyDownloading);
  metaEl.replaceChildren(
    el("span", { className: active ? "live-dot" : "live-dot live-dot--paused" }),
    document.createTextNode(`Обновлено ${formatTime(new Date())}`),
  );
}

function revealListContent(listEl: HTMLElement, next: HTMLElement, animate: boolean): void {
  const fromSkeleton = Boolean(listEl.querySelector(".skeleton-list"));
  listEl.replaceChildren(next);
  if (!animate) return;
  applyPopProgress(next, 0);
  playPop(next, true);
  if (fromSkeleton) {
    staggerIn(next.querySelectorAll(".torrent-list > li, .ttable tbody tr"));
  }
}

function paintTorrentList(refs: ListHostRefs, items: TorrentOut[], animate = false): void {
  const { listEl, countEl, metaEl } = refs;
  // Фильтрация/сортировка/пагинация — целиком на сервере (в т.ч. по «живым» полям из снимка).
  const shown = items;
  countEl.textContent = `${listTotal} ${listTotal === 1 ? "торрент" : listTotal < 5 ? "торрента" : "торрентов"}`;
  updateLiveMeta(metaEl, items);
  if (shown.length === 0) {
    const hasFilter = Boolean(listSearch || listStatusFilter || listLabelFilter || listEngineFilter);
    revealListContent(
      listEl,
      el("div", { className: "empty-state" }, [
        el("div", { className: "empty-state__icon" }, [icon("inbox")]),
        el("p", { className: "empty-state__title" }, [
          listTotal === 0 && !hasFilter ? "Пока пусто" : "Ничего не найдено",
        ]),
        el("p", {}, [
          listTotal === 0 && !hasFilter ? "Добавьте magnet, URL или .torrent ниже" : "Измените фильтр",
        ]),
      ]),
      animate,
    );
    renderPager();
    return;
  }

  const refresh = () =>
    void loadTorrents(refs.listEl, refs.countEl, refs.metaEl, {
      silent: true,
      scheduleNext: refs.scheduleNext,
    });
  const onSelectToggle = (id: number, checked: boolean) => {
    if (checked) selectedIds.add(id);
    else selectedIds.delete(id);
    selectionChanged?.();
  };
  if (listView === "table") {
    revealListContent(listEl, renderTorrentTable(shown, refresh, onSelectToggle), animate);
  } else {
    const ul = el("ul", { className: "torrent-list" });
    for (const t of shown) ul.append(renderTorrentCard(t, refresh, onSelectToggle));
    revealListContent(listEl, ul, animate);
  }
  renderPager();
}

function renderPager(): void {
  if (!pagerHost) return;
  const pages = Math.max(1, Math.ceil(listTotal / listPageSize));
  if (listPage > pages - 1) listPage = pages - 1;
  if (listPage < 0) listPage = 0;
  const start = listTotal === 0 ? 0 : listPage * listPageSize + 1;
  const end = Math.min(listTotal, (listPage + 1) * listPageSize);

  const sizeSel = el("select", { className: "list-filter__select pager__size" }) as HTMLSelectElement;
  for (const n of PAGE_SIZES) {
    const o = el("option", { value: String(n) }, [`${n} / стр.`]) as HTMLOptionElement;
    if (n === listPageSize) o.selected = true;
    sizeSel.append(o);
  }
  sizeSel.addEventListener("change", () => {
    listPageSize = parseInt(sizeSel.value, 10) || 50;
    lsSet("ui.pageSize", String(listPageSize));
    listPage = 0;
    listReload?.();
  });

  const first = el("button", { type: "button", className: "btn btn--sm pager__btn" }, ["«"]) as HTMLButtonElement;
  const prev = el("button", { type: "button", className: "btn btn--sm pager__btn" }, ["‹"]) as HTMLButtonElement;
  const next = el("button", { type: "button", className: "btn btn--sm pager__btn" }, ["›"]) as HTMLButtonElement;
  const last = el("button", { type: "button", className: "btn btn--sm pager__btn" }, ["»"]) as HTMLButtonElement;
  first.disabled = prev.disabled = listPage <= 0;
  next.disabled = last.disabled = listPage >= pages - 1;
  const go = (p: number) => {
    listPage = Math.min(Math.max(0, p), pages - 1);
    listReload?.();
  };
  first.addEventListener("click", () => go(0));
  prev.addEventListener("click", () => go(listPage - 1));
  next.addEventListener("click", () => go(listPage + 1));
  last.addEventListener("click", () => go(pages - 1));

  const info = el("span", { className: "pager__info" }, [
    listTotal === 0 ? "0" : `${start}–${end} из ${listTotal}`,
    el("span", { className: "pager__page" }, [` · стр. ${listPage + 1}/${pages}`]),
  ]);

  pagerHost.replaceChildren(
    el("div", { className: "pager__left" }, [sizeSel]),
    el("div", { className: "pager__right" }, [info, first, prev, next, last]),
  );
}

function showTorrentInList(refs: ListHostRefs, torrent: TorrentOut): void {
  paintTorrentList(refs, upsertTorrentInList(torrent));
}

async function loadTorrents(
  listEl: HTMLElement,
  countEl: HTMLElement,
  metaEl: HTMLElement,
  opts: {
    silent?: boolean;
    scheduleNext?: (items: TorrentOut[], pollOpts?: { fast?: boolean }) => void;
    fastPoll?: boolean;
  } = {},
): Promise<void> {
  stopListPoll();
  listAbort?.abort();
  const gen = ++listLoadGeneration;
  listAbort = new AbortController();
  const signal = listAbort.signal;
  if (!opts.silent) {
    listEl.classList.add("is-loading");
    // Первая загрузка/смена фильтра при пустом списке — покажем скелетоны, а не пустоту.
    if (!listEl.querySelector(".torrent-list, .ttable-wrap")) renderSkeletons(listEl);
  }

  try {
    const params = new URLSearchParams();
    params.set("limit", String(listPageSize));
    params.set("offset", String(listPage * listPageSize));
    const q = listSearch.trim();
    if (q) params.set("q", q);
    if (listStatusFilter) params.set("status", listStatusFilter);
    if (listLabelFilter) params.set("label", listLabelFilter);
    if (listEngineFilter) params.set("engine_id", listEngineFilter);
    if (listState) params.set("state", listState);
    params.set("sort", listSort);
    const page = await fetchJson<TorrentPageOut>(`/torrents?${params.toString()}`, { signal });
    if (signal.aborted || gen !== listLoadGeneration) return;
    listTotal = page.total;
    // Если из-за фильтра текущая страница ушла за пределы — вернёмся на последнюю и перезагрузим.
    const maxPage = Math.max(0, Math.ceil(listTotal / listPageSize) - 1);
    if (listPage > maxPage && listTotal > 0) {
      listPage = maxPage;
      void loadTorrents(listEl, countEl, metaEl, opts);
      return;
    }
    const items = page.items;
    lastListItems = items;
    paintTorrentList(
      { listEl, countEl, metaEl, scheduleNext: opts.scheduleNext ?? (() => {}) },
      items,
      !opts.silent,
    );
    opts.scheduleNext?.(items, opts.fastPoll ? { fast: true } : undefined);
  } catch (e) {
    if (signal.aborted || gen !== listLoadGeneration) return;
    showToast(e instanceof Error ? e.message : String(e), true);
  } finally {
    if (gen === listLoadGeneration) listEl.classList.remove("is-loading");
  }
}

function scheduleListPoll(
  listEl: HTMLElement,
  countEl: HTMLElement,
  metaEl: HTMLElement,
  items: TorrentOut[],
  pollOpts?: { fast?: boolean },
): void {
  stopListPoll();
  const ms = pollOpts?.fast ? POLL_MS.active : pickListPollMs(items);
  if (ms <= 0 || parseRoute().view !== "list") return;
  listPollTimer = setTimeout(() => {
    refreshListFacets?.();
    void loadTorrents(listEl, countEl, metaEl, {
      silent: true,
      scheduleNext: (next, nextOpts) => scheduleListPoll(listEl, countEl, metaEl, next, nextOpts),
    });
  }, ms);
}

// Живая панель сверху. Приоритет — WebSocket (Фаза 7); если фича выключена/недоступна —
// откат на SSE; при ошибке SSE — откат на таймерный поллинг.
// Последний известный общий объём раздач (из facets) и последние агрегаты сессии —
// чтобы дорисовывать «Объём раздач» в живую панель, которая обновляется из потока.
let lastTotalContentSize: number | null = null;
let lastCatalogTotal: number | null = null;
let lastCatalogEngines: Record<string, number> | null = null;
let lastSessionStats: SessionStats | null = null;
// Список подписывается сюда, чтобы счётчики фильтров шли вместе с верхней панелью.
let refreshListFacets: ((force?: boolean) => void) | null = null;

type CatalogFacets = {
  total?: number;
  total_size?: number | null;
  engines?: Record<string, number>;
  engine_sizes?: Record<string, number>;
};

function rememberCatalog(facets: CatalogFacets | null): void {
  if (!facets) return;
  if (typeof facets.total === "number") lastCatalogTotal = facets.total;
  if (facets.engines) lastCatalogEngines = facets.engines;
  if (facets.engine_sizes) lastEngineSizes = facets.engine_sizes;
  if (facets.total_size != null) {
    lastTotalContentSize = facets.total_size;
    if (lastSessionStats) lastSessionStats.total_size = facets.total_size;
  }
}

function catalogTorrentCount(id: string, online: boolean, live: number | undefined): number {
  if (lastCatalogEngines) return lastCatalogEngines[id] ?? 0;
  return online ? (live ?? 0) : 0;
}

function applySessionStats(sessionBarHost: HTMLElement, stats?: SessionStats | null): void {
  if (parseRoute().view !== "list") return;
  if (!stats) return;
  if (stats.total_size == null && lastTotalContentSize != null) {
    stats.total_size = lastTotalContentSize;
  }
  if (stats !== lastSessionStats) sampleUpload(stats.upload_rate);
  if (stats !== lastSessionStats && stats.by_engine) {
    sessionBarHost.dispatchEvent(new CustomEvent("engine-stats", { detail: stats.by_engine }));
  }
  lastSessionStats = stats;
  sessionBarHost.replaceChildren();
  fillAllTrays();
  refreshListFacets?.();
}

function startListSse(sessionBarHost: HTMLElement, onFallback: () => void): void {
  let url = `${API}/stream?interval=3`;
  const streamKey = getApiKey();
  if (streamKey) url += `&api_key=${encodeURIComponent(streamKey)}`;
  let es: EventSource;
  try {
    es = new EventSource(url);
  } catch {
    onFallback();
    return;
  }
  listStream = es;
  es.addEventListener("snapshot", (ev) => {
    if (listStream !== es || parseRoute().view !== "list") return;
    try {
      // Поток отдаёт только агрегаты для живой панели сверху. Список грузится постранично
      // отдельным поллингом (см. scheduleListPoll), поэтому здесь его НЕ трогаем.
      const data = JSON.parse((ev as MessageEvent).data) as { stats: SessionStats };
      applySessionStats(sessionBarHost, data.stats);
    } catch {
      /* ignore malformed frame */
    }
  });
  es.onerror = () => {
    // EventSource сам пытается переподключаться; не блокируем UI — откатываемся на поллинг.
    if (listStream === es) {
      stopListStream();
      onFallback();
    }
  };
}

function startListStream(_refs: ListHostRefs, sessionBarHost: HTMLElement, onFallback: () => void): void {
  stopListStream();
  if (wsAvailable()) {
    listStatsUnsub = wsSubscribe("stats", (msg) => {
      if (parseRoute().view !== "list") return;
      const data = msg.data as { stats?: SessionStats } | undefined;
      applySessionStats(sessionBarHost, data?.stats);
    });
    // Если WS окажется выключен/недоступен — переключаемся на SSE-поток.
    listUnavailOff = onWsUnavailable(() => {
      if (listStatsUnsub !== null) {
        listStatsUnsub();
        listStatsUnsub = null;
      }
      if (parseRoute().view === "list") startListSse(sessionBarHost, onFallback);
    });
    return;
  }
  startListSse(sessionBarHost, onFallback);
}

interface LabelCombo {
  /** Контрол для вставки в форму (селект + инлайн-поле «Новая метка»). */
  control: HTMLElement;
  /** Текущее значение метки (пусто, если «Без метки»). */
  value: () => string;
  /** Загрузить список меток с сервера и восстановить сохранённый выбор. */
  refresh: () => Promise<void>;
}

// Комбобокс метки: выпадающий список готовых меток + пункт «Новая метка…», при
// выборе которого список в той же строке превращается в поле ввода (кнопка ↩ —
// назад к списку). Опционально запоминает выбор в localStorage. Общий для окон
// «Добавить торрент» и «Создать торрент».
function createLabelCombo(opts?: { storageKey?: string; persist?: boolean }): LabelCombo {
  const NEW_LABEL = "__new__";
  const storageKey = opts?.storageKey ?? "ui.addLabel";
  const persist = opts?.persist ?? true;

  const select = el("select", { className: "select" }) as HTMLSelectElement;
  const input = el("input", {
    type: "text",
    placeholder: "Новая метка",
    className: "label-combo__input",
  }) as HTMLInputElement;
  const back = el("button", {
    type: "button",
    className: "btn btn--ghost btn--sm label-combo__back",
    title: "Выбрать из списка",
  }, ["↩"]) as HTMLButtonElement;
  const editWrap = el("div", { className: "label-combo__edit" }, [input, back]);
  editWrap.hidden = true;
  const control = el("div", { className: "label-combo" }, [select, editWrap]);

  let newMode = false;
  const value = () => (newMode ? input.value.trim() : select.value);
  const remember = () => {
    if (persist) lsSet(storageKey, value());
  };
  const showInput = () => {
    newMode = true;
    select.hidden = true;
    editWrap.hidden = false;
    input.focus();
  };
  const showSelect = () => {
    newMode = false;
    editWrap.hidden = true;
    select.hidden = false;
    if (select.value === NEW_LABEL) select.value = "";
    remember();
  };
  select.addEventListener("change", () => {
    if (select.value === NEW_LABEL) showInput();
    else remember();
  });
  input.addEventListener("input", remember);
  back.addEventListener("click", () => {
    input.value = "";
    showSelect();
  });

  const refresh = async () => {
    const saved = persist ? lsGet(storageKey) ?? "" : "";
    let labels: string[] = [];
    try {
      labels = await fetchJson<string[]>("/labels");
    } catch {
      /* список меток необязателен */
    }
    select.replaceChildren(
      el("option", { value: "" }, ["Без метки"]),
      ...labels.map((lb) => el("option", { value: lb }, [lb])),
      el("option", { value: NEW_LABEL }, ["Новая метка…"]),
    );
    if (saved && labels.includes(saved)) {
      select.value = saved;
      showSelectSilently();
    } else if (saved) {
      input.value = saved;
      select.value = NEW_LABEL;
      newMode = true;
      select.hidden = true;
      editWrap.hidden = false;
    } else {
      showSelectSilently();
    }
  };
  // Как showSelect, но без записи в localStorage (используется при восстановлении).
  const showSelectSilently = () => {
    newMode = false;
    editWrap.hidden = true;
    select.hidden = false;
  };

  return { control, value, refresh };
}

function mountAddPanel(
  savePathDefault: string,
  onAdded: (created?: TorrentOut) => void,
  onClose: () => void,
): HTMLElement {
  const dialog = el("div", {
    className: "modal-dialog intake",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "add-dialog-title",
  });

  const magnetPanel = el("div", { className: "tab-panel", "data-panel": "magnet", hidden: "" });
  const urlPanel = el("div", { className: "tab-panel", "data-panel": "url", hidden: "" });
  const filePanel = el("div", { className: "tab-panel", "data-panel": "file" });

  const magnetInput = el("input", {
    type: "text",
    className: "intake-input",
    placeholder: "magnet:?xt=urn:btih:…",
  }) as HTMLInputElement;
  const urlInput = el("input", {
    type: "url",
    className: "intake-input",
    placeholder: "https://example.com/file.torrent",
  }) as HTMLInputElement;
  const engineSelect = el("select", { className: "select" }) as HTMLSelectElement;
  engineSelect.append(el("option", { value: "" }, ["Загрузка движков…"]));
  const customPathInput = el("input", {
    type: "text",
    placeholder: `Напр. ${savePathDefault || "/data/b1"}/movies`,
    value: "",
  }) as HTMLInputElement;
  // Метка: общий комбобокс (готовые метки + «Новая метка…»), помнит выбор в ui.addLabel.
  const labelCombo = createLabelCombo({ storageKey: "ui.addLabel" });
  const nameInput = el("input", { type: "text", placeholder: "Название (необязательно)" }) as HTMLInputElement;
  const drop = intakeDrop({
    el: el as ElFn,
    icon,
    accept: ".torrent",
    multiple: true,
    title: "Перетащите .torrent",
    hint: "Один или несколько файлов",
    browse: "Выбрать файлы",
    onFiles: () => undefined,
  });
  const torrentFile = drop.input;

  let activeTab: "magnet" | "url" | "file" = "file";
  const switchTab = (name: "magnet" | "url" | "file") => {
    activeTab = name;
    magnetPanel.hidden = name !== "magnet";
    urlPanel.hidden = name !== "url";
    filePanel.hidden = name !== "file";
  };
  const tabs = intakeSegment({
    el: el as ElFn,
    icon,
    items: [
      { id: "file" as const, icon: "upload", label: "Файл" },
      { id: "magnet" as const, icon: "magnet", label: "Magnet" },
      { id: "url" as const, icon: "link", label: "URL" },
    ],
    initial: "file",
    onChange: switchTab,
  });

  magnetPanel.append(field("Magnet-ссылка", magnetInput));
  urlPanel.append(field("Ссылка на .torrent", urlInput));
  filePanel.append(drop.wrap);

  const advanced = el("details", { className: "advanced" });
  advanced.append(
    el("summary", {}, ["Дополнительно"]),
    field("Название", nameInput, "Если пусто — берётся из торрента"),
    field("Метка", labelCombo.control, "Выберите готовую или «Новая метка…» для своей"),
    field(
      "Свой путь",
      customPathInput,
      "Если задано — переопределяет выбор движка. Обычно /data/b1 для движка b1.",
    ),
  );

  const addBtn = el("button", { type: "button", className: "btn btn--primary" }, [
    "Добавить",
  ]) as HTMLButtonElement;

  dialog.append(
    intakeHead({
      el: el as ElFn,
      icon,
      mark: "file-plus",
      title: "Добавить торрент",
      titleId: "add-dialog-title",
      lead: "Файл, magnet или ссылка — и диск, куда класть раздачу.",
      closeBtn: modalCloseBtn(onClose),
    }),
    tabs.el,
    filePanel,
    magnetPanel,
    urlPanel,
    field("Движок", engineSelect, "Куда сохранять — хранилище выбранного движка"),
    advanced,
    intakeFoot(el as ElFn, addBtn),
  );

  void (async () => {
    try {
      const engines = await fetchJson<EngineOut[]>("/engines");
      engineSelect.replaceChildren();
      if (engines.length === 0) {
        engineSelect.append(el("option", { value: "" }, ["Нет движков"]));
        return;
      }
      let firstOnline = "";
      for (const e of engines) {
        const free = e.disk_free != null ? `своб. ${fmtBytes(e.disk_free)}` : "место неизв.";
        const total = e.disk_total != null ? ` из ${fmtBytes(e.disk_total)}` : "";
        const off = e.online === false ? " — офлайн" : "";
        const opt = el("option", { value: e.id }, [`${e.id} · ${free}${total}${off}`]) as HTMLOptionElement;
        if (e.online === false) opt.disabled = true;
        else if (!firstOnline) firstOnline = e.id;
        engineSelect.append(opt);
      }
      if (firstOnline) engineSelect.value = firstOnline;
    } catch (e) {
      engineSelect.replaceChildren(el("option", { value: "" }, ["Ошибка загрузки движков"]));
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  })();

  void labelCombo.refresh();

  // Куда добавлять: свой путь (если задан) приоритетнее выбора движка.
  const targetJson = (): { engine_id?: string; save_path?: string } | null => {
    const custom = customPathInput.value.trim();
    if (custom) return { save_path: custom };
    const eid = engineSelect.value;
    if (!eid) {
      showToast("Выберите движок или укажите свой путь", true);
      return null;
    }
    return { engine_id: eid };
  };
  const applyTargetToForm = (form: FormData): boolean => {
    const t = targetJson();
    if (!t) return false;
    if (t.engine_id) form.set("engine_id", t.engine_id);
    if (t.save_path) form.set("save_path", t.save_path);
    return true;
  };

  const doMagnet = async () => {
    const magnet_uri = magnetInput.value.trim();
    if (!magnet_uri) {
      showToast("Укажите magnet", true);
      return;
    }
    const target = targetJson();
    if (!target) return;
    try {
      const created = await fetchJson<TorrentOut>("/torrents", {
        method: "POST",
        body: JSON.stringify({
          magnet_uri,
          ...target,
          display_name: nameInput.value.trim(),
          label: labelCombo.value(),
        }),
      });
      magnetInput.value = "";
      nameInput.value = "";
      showToast("Торрент добавлен");
      onAdded(created);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  const doUrl = async () => {
    const url = urlInput.value.trim();
    if (!url) {
      showToast("Укажите URL", true);
      return;
    }
    const target = targetJson();
    if (!target) return;
    try {
      const created = await fetchJson<TorrentOut>("/torrents/url", {
        method: "POST",
        body: JSON.stringify({
          url,
          ...target,
          display_name: nameInput.value.trim(),
          label: labelCombo.value(),
        }),
      });
      urlInput.value = "";
      nameInput.value = "";
      showToast("Торрент загружен по URL");
      onAdded(created);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  const doFile = async () => {
    const files = torrentFile.files ? Array.from(torrentFile.files) : [];
    if (files.length === 0) {
      showToast("Выберите файл(ы)", true);
      return;
    }
    try {
      if (files.length === 1) {
        const body = new FormData();
        body.set("torrent_file", files[0], files[0].name);
        if (!applyTargetToForm(body)) return;
        body.set("display_name", nameInput.value.trim());
        body.set("label", labelCombo.value());
        const res = await fetch(`${API}/torrents/upload`, { method: "POST", headers: apiHeaders(false), body });
        await throwIfNotOk(res);
        const created = (await res.json()) as TorrentOut;
        torrentFile.value = "";
        nameInput.value = "";
        showToast("Торрент загружен");
        onAdded(created);
        return;
      }

      const body = new FormData();
      for (const f of files) body.append("torrent_files", f, f.name);
      if (!applyTargetToForm(body)) return;
      body.set("label", labelCombo.value());
      const res = await fetch(`${API}/torrents/upload-batch`, { method: "POST", headers: apiHeaders(false), body });
      await throwIfNotOk(res);
      const result = (await res.json()) as BatchUploadResult;
      torrentFile.value = "";
      if (result.failed === 0) {
        showToast(`Добавлено торрентов: ${result.ok}`);
      } else {
        const bad = result.items.filter((i) => !i.ok);
        const dups = bad.filter((i) => i.duplicate);
        if (dups.length === bad.length) {
          // Все пропущенные — дубли: показываем, на каком движке они уже есть.
          const lines = dups.map((i) => `${i.filename}: ${i.error ?? "уже добавлен"}`);
          const head =
            result.ok > 0
              ? `Добавлено ${result.ok}, уже были добавлены: ${dups.length}`
              : `Уже добавлены: ${dups.length}`;
          showToast(`${head}\n${lines.join("\n")}`, true);
        } else {
          const lines = bad.map((i) => `${i.filename}: ${i.error ?? "ошибка"}`);
          showToast(`Добавлено ${result.ok}, не добавлено ${result.failed}\n${lines.join("\n")}`, true);
        }
      }
      if (result.ok > 0) onAdded();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  addBtn.addEventListener("click", () => {
    if (activeTab === "magnet") void doMagnet();
    else if (activeTab === "url") void doUrl();
    else void doFile();
  });

  return dialog;
}

function showAddTorrentDialog(savePathDefault: string, onAdded: (created?: TorrentOut) => void): void {
  const overlay = el("div", { className: "modal-overlay" });
  let dismiss: () => Promise<void> = async () => {
    overlay.remove();
  };
  const close = () => {
    document.removeEventListener("keydown", onKey);
    void dismiss();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") close();
  };

  const dialog = mountAddPanel(
    savePathDefault,
    (created) => {
      close();
      onAdded(created);
    },
    close,
  );

  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  document.addEventListener("keydown", onKey);

  overlay.append(dialog);
  dismiss = presentModal(overlay);
}

function field(label: string, input: HTMLElement, hint?: string): HTMLElement {
  const f = el("div", { className: "field" });
  f.append(el("label", {}, [label, input]));
  if (hint) f.append(el("span", { className: "field__hint" }, [hint]));
  return f;
}

const SWITCH_SPRING = { type: "spring" as const, duration: 0.48, bounce: 0.22, restDelta: 0.4 };

function bindLoginInputFeel(inp: HTMLInputElement): void {
  let ctrl: MotionCtrl | null = null;
  let from = 0;
  const go = (pressed: boolean) => {
    const to = pressed ? 1 : 0;
    ctrl?.stop();
    if (reducedMotion()) {
      inp.style.transform = pressed ? "translateY(1px)" : "";
      from = to;
      return;
    }
    const start = from;
    ctrl = animate(start, to, {
      type: "spring",
      duration: 0.36,
      bounce: 0.16,
      onUpdate: (v) => {
        const t = Number(v);
        inp.style.transform = t < 0.02 ? "" : `translateY(${(t * 1.5).toFixed(2)}px)`;
      },
    }) as MotionCtrl;
    from = to;
  };
  inp.addEventListener("pointerdown", () => go(true));
  inp.addEventListener("pointerup", () => go(false));
  inp.addEventListener("pointercancel", () => go(false));
  inp.addEventListener("blur", () => go(false));
}

/** Переключатель с пружиной. Нужен на входе и дальше в кабинете. */
function switchControl(
  label: string,
  checked: boolean,
  onChange?: (on: boolean) => void,
): { el: HTMLButtonElement; get: () => boolean; set: (on: boolean, animated?: boolean) => void } {
  const thumb = el("span", { className: "switch__thumb" });
  const track = el("span", { className: "switch__track" }, [thumb]);
  const btn = el(
    "button",
    {
      type: "button",
      className: "switch",
      role: "switch",
      "aria-checked": checked ? "true" : "false",
    },
    [track, el("span", { className: "switch__text" }, [label])],
  ) as HTMLButtonElement;

  let on = checked;
  let fromX = 0;
  let motion: MotionCtrl | null = null;

  const travel = (): number => {
    const pad = Number.parseFloat(getComputedStyle(track).paddingLeft) || 3;
    return Math.max(0, track.clientWidth - thumb.offsetWidth - pad * 2);
  };

  const apply = (next: boolean, animated: boolean): void => {
    on = next;
    btn.classList.toggle("is-on", next);
    btn.setAttribute("aria-checked", next ? "true" : "false");
    const to = next ? travel() : 0;
    motion?.stop();
    if (!animated || reducedMotion() || !btn.isConnected) {
      thumb.style.transform = `translateX(${to}px)`;
      fromX = to;
      return;
    }
    const start = fromX;
    motion = animate(start, to, {
      ...SWITCH_SPRING,
      onUpdate: (v) => {
        thumb.style.transform = `translateX(${Number(v).toFixed(2)}px)`;
      },
    }) as MotionCtrl;
    fromX = to;
  };

  btn.addEventListener("click", () => {
    apply(!on, true);
    onChange?.(on);
  });

  return {
    el: btn,
    get: () => on,
    set: (value, animated = true) => apply(value, animated),
  };
}

/** Крестик закрытия попапа — одна иконка и размер во всех модалках. */
function modalCloseBtn(onClose: () => void): HTMLButtonElement {
  const btn = el(
    "button",
    { type: "button", className: "modal-close", "aria-label": "Закрыть" },
    [icon("x")],
  ) as HTMLButtonElement;
  btn.addEventListener("click", onClose);
  return btn;
}

/** Шапка модалки: заголовок + крестик, с разделительной чертой снизу. */
function modalHead(title: string, titleId: string, onClose: () => void, extra?: HTMLElement): HTMLElement {
  const close = modalCloseBtn(onClose);
  return el("div", { className: "modal-head panel__head--with-action" }, [
    el("h2", { id: titleId, className: "modal-title" }, [title]),
    extra ? el("div", { className: "modal-head__actions" }, [extra, close]) : close,
  ]);
}

const stripTorrentExt = (n: string): string => n.replace(/\.torrent$/i, "");

/** Поиск раздачи для замены: поле ввода + выпадающий список результатов из /torrents. */
function buildTorrentPicker(
  initialQuery: string,
  onChange: () => void,
): { el: HTMLElement; getId: () => number | null } {
  const wrap = el("div", { className: "torrent-picker" });
  const input = el("input", {
    type: "search",
    className: "list-filter__search",
    placeholder: "Поиск раздачи для замены…",
    value: initialQuery,
  }) as HTMLInputElement;
  const results = el("div", { className: "torrent-picker__results", hidden: "" });
  const chosenLbl = el("div", { className: "torrent-picker__chosen", hidden: "" });
  wrap.append(input, results, chosenLbl);
  let chosenId: number | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  const candLine = (t: TorrentOut) => `${t.display_name} · ${t.engine_id} · ${t.save_path}`;

  const runSearch = async () => {
    const q = input.value.trim();
    if (!q) {
      results.hidden = true;
      results.replaceChildren();
      return;
    }
    try {
      const page = await fetchJson<TorrentPageOut>(
        `/torrents?q=${encodeURIComponent(q)}&limit=8&sort=name`,
      );
      results.replaceChildren();
      if (page.items.length === 0) {
        results.append(el("div", { className: "torrent-picker__empty" }, ["Ничего не найдено"]));
      } else {
        for (const t of page.items) {
          const opt = el("button", { type: "button", className: "torrent-picker__item" }, [candLine(t)]);
          opt.addEventListener("click", () => {
            chosenId = t.id;
            chosenLbl.replaceChildren(
              el("span", { className: "badge badge--seeding" }, ["выбрано"]),
              document.createTextNode(` ${t.display_name} · ${t.engine_id}`),
            );
            chosenLbl.hidden = false;
            results.hidden = true;
            input.value = t.display_name;
            onChange();
          });
          results.append(opt);
        }
      }
      results.hidden = false;
    } catch (e) {
      results.replaceChildren(
        el("div", { className: "torrent-picker__empty" }, [e instanceof Error ? e.message : String(e)]),
      );
      results.hidden = false;
    }
  };

  input.addEventListener("input", () => {
    chosenId = null;
    chosenLbl.hidden = true;
    onChange();
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => void runSearch(), 300);
  });
  void runSearch();

  return { el: wrap, getId: () => chosenId };
}

function updateChangeBtn(label: string, onClick: () => void): HTMLButtonElement {
  const btn = el("button", { type: "button", className: "btn btn--ghost btn--sm update-row__change" }, [
    label,
  ]) as HTMLButtonElement;
  btn.addEventListener("click", onClick);
  return btn;
}

function updateDestBlock(t: TorrentOut, action: HTMLElement): HTMLElement {
  return el("div", { className: "update-row__dest" }, [
    el("div", { className: "update-row__hit" }, [
      el("div", { className: "update-row__k" }, ["Заменю"]),
      el("div", { className: "update-row__dest-name" }, [t.display_name]),
      el("div", { className: "update-row__dest-meta" }, [`${t.engine_id} · ${t.save_path}`]),
    ]),
    action,
  ]);
}

/** Строка одного файла в диалоге обновления: автосовпадение / выбор / ручной поиск. */
function buildUpdateRow(
  file: File,
  candidates: TorrentOut[],
  onChange: () => void,
): { el: HTMLElement; getTargetId: () => number | null } {
  const row = el("div", { className: "update-row" });
  const status = el("span", { className: "badge update-row__status" });
  const head = el("div", { className: "update-row__head" }, [
    el("span", { className: "update-row__mark", "aria-hidden": "true" }, [icon("file")]),
    el("div", { className: "update-row__file" }, [file.name]),
    status,
  ]);
  const body = el("div", { className: "update-row__body" });
  row.append(head, body);

  const candLine = (t: TorrentOut) => `${t.display_name} · ${t.engine_id} · ${t.save_path}`;
  let getId: () => number | null = () => null;

  const paintStatus = (kind: "seeding" | "queued" | "paused", text: string) => {
    status.className = `badge badge--${kind} update-row__status`;
    status.textContent = text;
  };

  const showPicker = () => {
    paintStatus("paused", "вручную");
    const picker = buildTorrentPicker(stripTorrentExt(file.name), onChange);
    body.replaceChildren(
      el("div", { className: "update-row__k" }, ["Выберите раздачу"]),
      picker.el,
    );
    staggerIn(body.children, 0.04);
    getId = picker.getId;
    onChange();
  };

  if (candidates.length === 1) {
    const t = candidates[0];
    paintStatus("seeding", "найдено");
    body.append(updateDestBlock(t, updateChangeBtn("Изменить", showPicker)));
    getId = () => t.id;
  } else if (candidates.length > 1) {
    const t0 = candidates[0];
    paintStatus("queued", `совпадений: ${candidates.length}`);
    const sel = el("select", { className: "list-filter__select update-row__select" }) as HTMLSelectElement;
    for (const t of candidates) sel.append(el("option", { value: String(t.id) }, [candLine(t)]));
    const hit = el("div", { className: "update-row__hit" }, [
      el("div", { className: "update-row__k" }, ["Заменю одну из"]),
      sel,
      el("div", { className: "update-row__dest-meta" }, [`${t0.engine_id} · ${t0.save_path}`]),
    ]);
    sel.addEventListener("change", () => {
      const t = candidates.find((c) => String(c.id) === sel.value);
      const meta = hit.querySelector(".update-row__dest-meta");
      if (t && meta) meta.textContent = `${t.engine_id} · ${t.save_path}`;
      onChange();
    });
    body.append(el("div", { className: "update-row__dest" }, [hit, updateChangeBtn("Вручную", showPicker)]));
    getId = () => (sel.value ? Number(sel.value) : null);
  } else {
    showPicker();
    paintStatus("paused", "не найдено");
  }

  return { el: row, getTargetId: () => getId() };
}

/** Диалог «Обновить торрент»: загрузка новых .torrent и замена существующих раздач
    с сохранением движка/пути/скачанного (recheck докачивает только новое). */
function showUpdateTorrentDialog(onDone: () => void): void {
  const overlay = el("div", { className: "modal-overlay" });
  let dismiss: () => Promise<void> = async () => {
    overlay.remove();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") close();
  };
  const close = () => {
    document.removeEventListener("keydown", onKey);
    void dismiss();
  };

  const dialog = el("div", {
    className: "modal-dialog intake modal-dialog--wide",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "update-dialog-title",
  });
  const rowsHost = el("div", { className: "update-rows" });
  const replaceBtn = el("button", { type: "button", className: "btn btn--primary" }, [
    "Заменить",
  ]) as HTMLButtonElement;
  replaceBtn.disabled = true;

  let rows: { file: File; getTargetId: () => number | null }[] = [];
  const syncReplaceBtn = () => {
    replaceBtn.disabled = rows.length === 0 || !rows.some((r) => r.getTargetId() != null);
  };

  const applyFiles = async (files: File[]) => {
    rows = [];
    rowsHost.replaceChildren();
    if (files.length === 0) {
      syncReplaceBtn();
      return;
    }
    const bad = files.filter((f) => !f.name.toLowerCase().endsWith(".torrent"));
    if (bad.length > 0) {
      showToast("Поддерживаются только .torrent-файлы", true);
    }
    const good = files.filter((f) => f.name.toLowerCase().endsWith(".torrent"));
    if (good.length === 0) {
      syncReplaceBtn();
      return;
    }
    rowsHost.append(el("p", { className: "field__hint" }, ["Поиск совпадений…"]));
    let result: UpdateMatchResult;
    try {
      result = await fetchJson<UpdateMatchResult>("/torrents/update/match", {
        method: "POST",
        body: JSON.stringify({ filenames: good.map((f) => f.name) }),
      });
    } catch (e) {
      rowsHost.replaceChildren(
        el("p", { className: "field__hint" }, [e instanceof Error ? e.message : String(e)]),
      );
      return;
    }
    rowsHost.replaceChildren();
    good.forEach((f, i) => {
      const ctl = buildUpdateRow(f, result.items[i]?.candidates ?? [], syncReplaceBtn);
      rows.push({ file: f, getTargetId: ctl.getTargetId });
      rowsHost.append(ctl.el);
    });
    staggerIn(rowsHost.children, 0.045);
    syncReplaceBtn();
  };

  const drop = intakeDrop({
    el: el as ElFn,
    icon,
    accept: ".torrent",
    multiple: true,
    title: "Перетащите новый .torrent",
    hint: "Сезон с новой серией — найду старую раздачу",
    browse: "Выбрать файлы",
    onFiles: (files) => {
      void applyFiles(files);
    },
  });

  dialog.append(
    intakeHead({
      el: el as ElFn,
      icon,
      mark: "swap",
      title: "Обновить торрент",
      titleId: "update-dialog-title",
      lead: "Новый .torrent вместо старой раздачи. Движок, путь и скачанное сохранятся.",
      closeBtn: modalCloseBtn(close),
    }),
    drop.wrap,
    rowsHost,
    intakeFoot(el as ElFn, replaceBtn),
  );

  replaceBtn.addEventListener("click", async () => {
    const tasks = rows
      .map((r) => ({ file: r.file, id: r.getTargetId() }))
      .filter((t): t is { file: File; id: number } => t.id != null);
    if (tasks.length === 0) {
      showToast("Не выбрана раздача для замены", true);
      return;
    }
    replaceBtn.disabled = true;
    replaceBtn.textContent = "Заменяю…";
    let ok = 0;
    const errors: string[] = [];
    for (const t of tasks) {
      try {
        const body = new FormData();
        body.set("torrent_file", t.file, t.file.name);
        const res = await fetch(`${API}/torrents/${t.id}/replace`, {
          method: "POST",
          headers: apiHeaders(false),
          body,
        });
        await throwIfNotOk(res);
        ok += 1;
      } catch (e) {
        errors.push(`${t.file.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (ok > 0) {
      showToast(`Обновлено: ${ok}${errors.length ? `, ошибок: ${errors.length}` : ""}`, errors.length > 0);
    } else {
      showToast(errors[0] ?? "Не удалось обновить", true);
    }
    close();
    onDone();
  });

  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  document.addEventListener("keydown", onKey);
  overlay.append(dialog);
  dismiss = presentModal(overlay);
}

function enginePrefix(id: string): string {
  return id.match(/^[a-z]+/i)?.[0].toUpperCase() ?? "#";
}

function mountListShell(root: HTMLElement): void {
  const metaEl = el("div", { className: "app-header__meta" });
  const listHost = el("div", { id: "torrent-list-host" });
  const countEl = el("span", { className: "list-toolbar__count" });
  const sessionBarHost = el("div", { id: "session-bar-host" });
  const listRefs: ListHostRefs = {
    listEl: listHost,
    countEl,
    metaEl,
    scheduleNext: (items, pollOpts) => scheduleListPoll(listHost, countEl, metaEl, items, pollOpts),
  };

  const refresh = (opts?: { afterAdd?: boolean }) => {
    void refreshFacets(true);
    void loadTorrents(listHost, countEl, metaEl, {
      silent: lastListItems.length > 0 && !opts?.afterAdd,
      fastPoll: opts?.afterAdd,
      scheduleNext: listRefs.scheduleNext,
    });
  };

  const repaint = () => paintTorrentList(listRefs, lastListItems);

  // Фильтр/поиск/сортировка/размер страницы меняют выборку на сервере — сбрасываем на
  // первую страницу и перезагружаем. Навигация по страницам идёт через listReload.
  const reloadFromFilters = () => {
    listPage = 0;
    void refresh();
  };
  listReload = () => void refresh();

  const onAdded = (created?: TorrentOut) => {
    if (created) showTorrentInList(listRefs, created);
    void refresh({ afterAdd: true });
  };

  let searchDebounce: ReturnType<typeof setTimeout> | null = null;
  let searchListDebounce: ReturnType<typeof setTimeout> | null = null;
  const clearSearchTimers = () => {
    if (searchDebounce) clearTimeout(searchDebounce);
    if (searchListDebounce) clearTimeout(searchListDebounce);
    searchDebounce = null;
    searchListDebounce = null;
  };
  const SEARCH_STATUS: Record<string, string> = {
    seeding: "Раздача",
    downloading: "Загрузка",
    checking: "В работе · проверка",
    check_queued: "Очередь · проверка",
    migrating: "В работе · перенос",
    migrate_queued: "Очередь · перенос",
    paused: "Пауза",
  };
  const searchInput = el("input", {
    type: "text",
    placeholder: "Поиск…",
    className: "search-dock__input",
    value: listSearch,
    "aria-label": "Поиск",
    autocomplete: "off",
    spellcheck: "false",
  }) as HTMLInputElement;
  const searchToggle = el(
    "button",
    {
      type: "button",
      className: "search-dock__toggle",
      title: "Поиск",
      "aria-label": "Поиск",
      "aria-expanded": "false",
    },
    [icon("search")],
  );
  const searchClose = el(
    "button",
    {
      type: "button",
      className: "search-dock__close",
      title: "Очистить и закрыть",
      "aria-label": "Очистить и закрыть",
    },
    [icon("x")],
  );
  const searchRow = el("div", { className: "search-dock__row" }, [
    searchInput,
    searchClose,
  ]);
  const searchForm = el("form", { className: "search-dock__shell", role: "search" }, [searchRow]);
  const searchResults = el("div", { className: "search-palette__results", role: "listbox" });
  const searchPanel = el("div", {
    className: "search-palette__panel",
    role: "dialog",
    "aria-modal": "true",
    "aria-hidden": "true",
    "aria-label": "Поиск",
  }, [searchResults]);
  const searchScrim = el("div", { className: "search-palette__scrim" });
  const searchLayer = el("div", { className: "search-palette" }, [searchScrim]);
  const searchDock = el("div", { className: "search-dock" }, [searchToggle, searchForm, searchPanel]);
  const syncSearchToggle = () => {
    const on = Boolean(listSearch.trim());
    searchToggle.classList.toggle("is-active", on);
    searchDock.classList.toggle("has-query", on);
  };
  type SearchAction =
    | { kind: "torrent"; t: TorrentOut }
    | { kind: "query"; q: string }
    | { kind: "recent"; item: SearchHistoryItem }
    | {
        kind: "title";
        title: string;
        pretty: string;
        season: number | null;
        query: string;
        count: number;
        label: string;
      };
  let searchOpen = false;
  let searchActions: SearchAction[] = [];
  let searchShowingHistory = false;
  let searchActive = 0;
  let searchFetchGen = 0;
  type SearchAnim = { stop: () => void; finished: Promise<unknown> };
  let searchMotion: SearchAnim[] = [];
  const stopSearchMotion = () => {
    for (const a of searchMotion) a.stop();
    searchMotion = [];
  };
  const searchClosedW = () => 2.4 * 16;
  const searchOpenW = () => {
    if (window.innerWidth <= 640) {
      const left = Math.max(8, searchDock.getBoundingClientRect().left);
      return Math.max(200, window.innerWidth - left - 12);
    }
    return 20 * 16;
  };
  let searchWidth = searchClosedW();
  let searchPanelReady = false;
  const searchProgress = (w: number) => {
    const a = searchClosedW();
    const b = searchOpenW();
    return Math.min(1, Math.max(0, (w - a) / (b - a || 1)));
  };
  const paintPanelFrame = (p: number) => {
    if (!searchOpen || !searchPanelReady) {
      searchPanel.style.opacity = "0";
      searchPanel.style.transform = "translateZ(0) translateY(-12px)";
      searchPanel.style.pointerEvents = "none";
      return;
    }
    searchPanel.style.opacity = String(p);
    searchPanel.style.transform = `translateZ(0) translateY(${((1 - p) * -12).toFixed(2)}px)`;
    searchPanel.style.pointerEvents = "auto";
  };
  const sizeSearchPanel = () => {
    const r = searchDock.getBoundingClientRect();
    const width = Math.min(36 * 16, window.innerWidth - Math.max(8, r.left) - 8);
    searchPanel.style.width = `${Math.max(width, 280)}px`;
    searchPanel.style.maxHeight = `${Math.min(28 * 16, window.innerHeight - r.bottom - 16)}px`;
  };
  const restSearchChrome = () => {
    searchWidth = searchClosedW();
    searchForm.style.width = `${searchWidth}px`;
    searchPanel.style.opacity = "";
    searchPanel.style.transform = "";
    searchScrim.style.opacity = "";
    searchPanelReady = false;
  };
  const applySearchWidth = (w: number) => {
    searchWidth = w;
    searchForm.style.width = `${w}px`;
    const p = searchProgress(w);
    searchScrim.style.opacity = String(Math.min(1, p * 1.1));
    paintPanelFrame(p);
  };
  const markPanelReady = () => {
    searchPanelReady = true;
    paintPanelFrame(searchProgress(searchWidth));
  };
  const hitsFromList = (): TorrentOut[] => {
    const q = searchInput.value.trim().toLowerCase();
    const src = q
      ? lastListItems.filter((t) => {
          const name = t.display_name.toLowerCase();
          const label = (t.label || "").toLowerCase();
          return name.includes(q) || label.includes(q) || t.engine_id.toLowerCase().includes(q);
        })
      : lastListItems;
    return src.slice(0, 24);
  };
  const playSearch = async (open: boolean): Promise<void> => {
    stopSearchMotion();
    sizeSearchPanel();
    const to = open ? searchOpenW() : searchClosedW();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      applySearchWidth(to);
      return;
    }
    const ctrl = animate(searchWidth, to, {
      type: "spring",
      duration: 0.58,
      bounce: 0.03,
      restDelta: 0.4,
      onUpdate: applySearchWidth,
    }) as SearchAnim;
    searchMotion = [ctrl];
    await ctrl.finished.catch(() => undefined);
  };
  const onSearchLayout = () => {
    if (!searchOpen) return;
    applySearchWidth(searchOpenW());
    sizeSearchPanel();
  };
  const applySearchQuery = (value: string) => {
    listSearch = value;
    lsSet("ui.search", listSearch);
    syncSearchToggle();
    syncReset();
  };
  const historyActions = (): SearchAction[] =>
    readSearchHistory().map((h) => {
      if (h.torrentId != null) {
        const live = lastListItems.find((t) => t.id === h.torrentId);
        if (live) return { kind: "torrent", t: live };
        return { kind: "recent", item: h };
      }
      return { kind: "query", q: h.q };
    });
  const runSearchAction = (a: SearchAction) => {
    if (a.kind === "title") {
      searchInput.value = a.query;
      applySearchQuery(a.query);
      rememberSearch({ q: a.query, name: a.pretty });
      clearSearchTimers();
      setSearchOpen(false);
      reloadFromFilters();
      return;
    }
    if (a.kind === "query") {
      searchInput.value = a.q;
      applySearchQuery(a.q);
      rememberSearch({ q: a.q });
      clearSearchTimers();
      reloadFromFilters();
      setSearchOpen(false);
      return;
    }
    const recent = a.kind === "recent" ? a.item : null;
    const t = a.kind === "torrent" ? a.t : null;
    const id = t?.id ?? recent?.torrentId;
    if (id == null) return;
    rememberSearch({
      q: searchInput.value.trim() || t?.display_name || recent?.name || recent?.q || "",
      torrentId: id,
      name: t?.display_name || recent?.name,
      engine: t?.engine_id || recent?.engine,
      status: t?.status || recent?.status,
      label: t?.label || recent?.label,
    });
    applySearchQuery(searchInput.value);
    clearSearchTimers();
    setSearchOpen(false);
    setHashDetail(id);
  };
  const paintSearchActions = (actions: SearchAction[], opts?: { scroll?: boolean; motion?: boolean }) => {
    searchActions = actions;
    if (searchActive >= actions.length) searchActive = actions.length ? actions.length - 1 : 0;
    searchResults.replaceChildren();
    if (actions.length === 0) {
      const empty = searchInput.value.trim()
        ? "Ничего не найдено"
        : "Здесь появятся недавние поиски";
      searchResults.append(el("div", { className: "search-palette__empty" }, [empty]));
      if (opts?.motion !== false) staggerIn(searchResults.children);
      if (searchOpen) markPanelReady();
      return;
    }
    const markActive = () => {
      const items = searchResults.querySelectorAll(".search-palette__item");
      items.forEach((n, i) => n.classList.toggle("is-active", i === searchActive));
    };
    actions.forEach((a, i) => {
      const kids: (string | Node)[] = [];
      if (a.kind === "title") {
        const season = formatSeason(a.season);
        kids.push(
          el("span", { className: "search-palette__title" }, [a.pretty]),
          el("span", { className: "search-palette__desc" }, [
            a.label ? `${formatReleaseCount(a.count)} · ${a.label}` : formatReleaseCount(a.count),
          ]),
          el("span", { className: "search-palette__cat" }, [season || "без сезона"]),
        );
      } else if (a.kind === "query") {
        const parsed = parseReleaseName(a.q);
        const season = formatSeason(parsed.season);
        kids.push(
          el("span", { className: "search-palette__title" }, [parsed.pretty || a.q]),
          el("span", { className: "search-palette__desc" }, ["Недавний поиск"]),
          el("span", { className: "search-palette__cat" }, [season || icon("clock")]),
        );
      } else if (a.kind === "torrent") {
        kids.push(
          el("span", { className: "search-palette__title" }, [a.t.display_name]),
          el("span", { className: "search-palette__desc" }, [
            `${SEARCH_STATUS[a.t.status] ?? a.t.status} · ${a.t.engine_id}`,
          ]),
          el("span", { className: "search-palette__cat" }, [a.t.label || "без метки"]),
        );
      } else {
        kids.push(
          el("span", { className: "search-palette__title" }, [a.item.name || a.item.q]),
          el("span", { className: "search-palette__desc" }, [
            a.item.engine
              ? `${SEARCH_STATUS[a.item.status ?? ""] ?? "Недавняя раздача"} · ${a.item.engine}`
              : "Недавняя раздача",
          ]),
          el("span", { className: "search-palette__cat" }, [a.item.label || "без метки"]),
        );
      }
      const row = el("button", {
        type: "button",
        className: `search-palette__item${i === searchActive ? " is-active" : ""}`,
        role: "option",
        "aria-selected": i === searchActive ? "true" : "false",
      }, kids);
      row.addEventListener("mouseenter", () => {
        searchActive = i;
        markActive();
      });
      row.addEventListener("click", () => runSearchAction(a));
      if (!searchShowingHistory) {
        searchResults.append(row);
        return;
      }
      const forget = el("button", {
        type: "button",
        className: "search-palette__forget",
        title: "Убрать из истории",
        "aria-label": "Убрать из истории",
      }, [icon("x")]);
      forget.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (a.kind === "query" || a.kind === "title") forgetSearch({ q: a.kind === "query" ? a.q : a.query });
        else if (a.kind === "torrent") forgetSearch({ torrentId: a.t.id });
        else forgetSearch({ torrentId: a.item.torrentId, q: a.item.q });
        showSearchPalette();
      });
      const wrap = el("div", { className: "search-palette__row" }, [row, forget]);
      wrap.addEventListener("mouseenter", () => {
        searchActive = i;
        markActive();
      });
      searchResults.append(wrap);
    });
    if (searchShowingHistory) {
      const clear = el("button", {
        type: "button",
        className: "search-palette__clear",
      }, ["Очистить историю"]);
      clear.addEventListener("click", () => {
        clearSearchHistory();
        showSearchPalette();
      });
      searchResults.append(clear);
    }
    if (opts?.scroll !== false) {
      const activeEl = searchResults.querySelectorAll(".search-palette__item")[searchActive] as
        | HTMLElement
        | undefined;
      activeEl?.scrollIntoView({ block: "nearest" });
    }
    if (opts?.motion !== false) staggerIn(searchResults.children);
    if (searchOpen) markPanelReady();
  };
  const paintSearchHits = (items: TorrentOut[], opts?: { scroll?: boolean }) => {
    paintSearchActions(
      groupReleasesBySeason(items)
        .slice(0, 16)
        .map((g) => ({ kind: "title" as const, ...g })),
      opts,
    );
  };
  const showSearchPalette = () => {
    const q = searchInput.value.trim();
    if (!q) {
      searchShowingHistory = true;
      searchActive = 0;
      paintSearchActions(historyActions(), { scroll: false });
      return;
    }
    searchShowingHistory = false;
    searchActive = 0;
    paintSearchHits(hitsFromList(), { scroll: false });
    void fetchSearchHits();
  };
  const fetchSearchHits = async () => {
    const q = searchInput.value.trim();
    if (!q) {
      showSearchPalette();
      return;
    }
    const gen = ++searchFetchGen;
    const params = new URLSearchParams({ limit: "80", sort: "name", q });
    try {
      const page = await fetchJson<TorrentPageOut>(`/torrents?${params.toString()}`);
      if (gen !== searchFetchGen || !searchOpen) return;
      searchShowingHistory = false;
      searchActive = 0;
      paintSearchHits(page.items, { scroll: false });
    } catch (e) {
      if (gen !== searchFetchGen || !searchOpen) return;
      searchResults.replaceChildren(
        el("div", { className: "search-palette__empty" }, [
          e instanceof Error ? e.message : "Не удалось найти",
        ]),
      );
      if (searchOpen) markPanelReady();
    }
  };
  const bindSearchEsc = () => {
    if (onSearchOverlayEsc) return;
    onSearchOverlayEsc = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        setSearchOpen(false);
        return;
      }
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        if (searchActions.length === 0) return;
        searchActive =
          ev.key === "ArrowDown"
            ? (searchActive + 1) % searchActions.length
            : (searchActive - 1 + searchActions.length) % searchActions.length;
        paintSearchActions(searchActions, { motion: false });
      }
    };
    document.addEventListener("keydown", onSearchOverlayEsc);
  };
  const unbindSearchEsc = () => {
    if (!onSearchOverlayEsc) return;
    document.removeEventListener("keydown", onSearchOverlayEsc);
    onSearchOverlayEsc = null;
  };
  const setSearchOpen = (open: boolean, opts?: { clear?: boolean; focus?: boolean }): void => {
    if (!open && !searchOpen) {
      if (opts?.clear && (listSearch || searchInput.value)) {
        searchInput.value = "";
        applySearchQuery("");
        clearSearchTimers();
        reloadFromFilters();
      }
      syncSearchToggle();
      return;
    }
    searchOpen = open;
    searchToggle.setAttribute("aria-expanded", open ? "true" : "false");
    searchPanel.setAttribute("aria-hidden", open ? "false" : "true");
    if (open) {
      searchPanelReady = false;
      searchPanel.style.opacity = "0";
      showSearchPalette();
      searchDock.classList.add("is-open");
      if (!searchLayer.isConnected) document.body.append(searchLayer);
      searchLayer.classList.add("is-open");
      window.addEventListener("resize", onSearchLayout);
      window.addEventListener("scroll", onSearchLayout, true);
      bindSearchEsc();
      void playSearch(true);
      if (opts?.focus !== false) window.setTimeout(() => searchInput.focus(), 180);
    } else {
      window.removeEventListener("resize", onSearchLayout);
      window.removeEventListener("scroll", onSearchLayout, true);
      unbindSearchEsc();
      searchPanelReady = false;
      paintPanelFrame(0);
      searchLayer.classList.remove("is-open");
      searchScrim.style.opacity = "0";
      void playSearch(false).then(() => {
        if (searchOpen) return;
        searchDock.classList.remove("is-open");
        searchLayer.remove();
        restSearchChrome();
      });
      if (opts?.clear && (listSearch || searchInput.value)) {
        searchInput.value = "";
        applySearchQuery("");
        clearSearchTimers();
        reloadFromFilters();
      }
    }
    syncSearchToggle();
  };
  searchInput.addEventListener("input", () => {
    applySearchQuery(searchInput.value);
    if (!searchInput.value.trim()) {
      clearSearchTimers();
      showSearchPalette();
      reloadFromFilters();
      return;
    }
    paintSearchHits(hitsFromList(), { scroll: false });
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => void fetchSearchHits(), 160);
    if (searchListDebounce) clearTimeout(searchListDebounce);
    searchListDebounce = setTimeout(() => reloadFromFilters(), 400);
  });
  searchScrim.addEventListener("click", () => setSearchOpen(false));
  searchToggle.addEventListener("click", () => setSearchOpen(!searchOpen));
  searchClose.addEventListener("click", () => setSearchOpen(false, { clear: true }));
  searchForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (searchActions[searchActive]) {
      runSearchAction(searchActions[searchActive]);
      return;
    }
    const q = searchInput.value.trim();
    if (q) rememberSearch({ q });
    clearSearchTimers();
    applySearchQuery(searchInput.value);
    reloadFromFilters();
    setSearchOpen(false);
  });
  syncSearchToggle();

  const statusSelect = el("select", { className: "list-filter__select" }) as HTMLSelectElement;
  const statusOpts: { val: string; label: string; group?: boolean; nest?: boolean }[] = [
    { val: "__library", label: "Основные", group: true },
    { val: "", label: "Все статусы", nest: true },
    { val: "seeding", label: "Раздача", nest: true },
    { val: "downloading", label: "Загрузка", nest: true },
    { val: "paused", label: "Пауза", nest: true },
    { val: "__work", label: "В работе", group: true },
    { val: "checking", label: "Проверка", nest: true },
    { val: "migrating", label: "Перенос", nest: true },
    { val: "disk_queued", label: "Очередь", nest: true },
  ];
  for (const item of statusOpts) {
    const o = el("option", { value: item.val }, [item.label]) as HTMLOptionElement;
    o.dataset.base = item.label;
    if (item.group) {
      o.disabled = true;
      o.dataset.group = "1";
      o.dataset.nocount = "1";
    }
    if (item.nest) o.dataset.nest = "1";
    if (item.val === listStatusFilter) o.selected = true;
    statusSelect.append(o);
  }
  statusSelect.addEventListener("change", () => {
    listStatusFilter = statusSelect.value;
    lsSet("ui.status", listStatusFilter);
    reloadFromFilters();
    syncReset();
  });

  const labelSelect = el("select", { className: "list-filter__select" }) as HTMLSelectElement;
  const labelSuggestions = el("datalist", { id: "label-suggestions" }) as HTMLDataListElement;
  function syncFilterOptions(
    select: HTMLSelectElement, title: string, values: string[], selected: string,
  ): void {
    // Не теряем активный фильтр, если последнюю раздачу перенесли или переметили.
    if (selected && !values.includes(selected)) values.push(selected);
    const grouped = select === engineSelect;
    const rows = [{ value: "", text: title, heading: false }];
    if (grouped) {
      values.sort((a, b) => enginePrefix(a).localeCompare(enginePrefix(b)) || a.localeCompare(b, "en", { numeric: true }));
    }
    let previous = "";
    for (const value of values) {
      const prefix = grouped ? enginePrefix(value) : "";
      if (prefix !== previous) {
        rows.push({ value: "", text: prefix === "#" ? "Другие" : "Группа " + prefix, heading: true });
        previous = prefix;
      }
      rows.push({ value, text: value, heading: false });
    }
    if (select.length === rows.length && rows.every((row, i) => {
      const opt = select.options[i];
      return opt.value === row.value && opt.dataset.base === row.text && opt.disabled === row.heading;
    })) return;
    select.replaceChildren(...rows.map(({ value, text, heading }) => {
      const opt = new Option(text, value);
      opt.dataset.base = text;
      if (heading) {
        opt.disabled = true;
        opt.dataset.group = "1";
      } else if (grouped && value) opt.dataset.nest = "1";
      return opt;
    }));
    select.value = selected;
    if (select === labelSelect) {
      labelSuggestions.replaceChildren(...values.map((value) => new Option("", value)));
    }
  }
  labelSelect.addEventListener("change", () => {
    listLabelFilter = labelSelect.value;
    lsSet("ui.label", listLabelFilter);
    reloadFromFilters();
    syncReset();
  });

  const engineSelect = el("select", { className: "list-filter__select" }) as HTMLSelectElement;
  function syncCatalogFilters(): void {
    syncFilterOptions(labelSelect, "Все метки", Object.keys(facets?.labels ?? {}).sort(), listLabelFilter);
    syncFilterOptions(engineSelect, "Все движки", Object.keys(facets?.engines ?? {}).sort(), listEngineFilter);
    applyFacetCounts();
  }
  engineSelect.addEventListener("change", () => {
    listEngineFilter = engineSelect.value;
    lsSet("ui.engine", listEngineFilter);
    reloadFromFilters();
    syncReset();
  });

  const sortSelect = el("select", {
    className: "list-filter__select sort-select",
    title: "Сортировка",
    "aria-label": "Сортировка",
  }) as HTMLSelectElement;
  for (const [val, label] of [
    ["name", "Имя"],
    ["added", "Новые"],
    ["up", "Скорость"],
    ["down", "Скачивание"],
    ["peers", "Пиры"],
    ["seeds", "Сиды"],
    ["uploaded", "Роздано всего"],
    ["ratio", "Рейтинг"],
    ["size", "Размер"],
    ["progress", "Прогресс"],
    ["engine", "Движок"],
    ["label", "Метка"],
    ["status", "Статус"],
  ]) {
    const o = el("option", { value: val }, [label]) as HTMLOptionElement;
    if (val === listSort) o.selected = true;
    sortSelect.append(o);
  }
  const fitSort = () => fitSelectToSelected(sortSelect);
  sortSelect.addEventListener("change", () => {
    listSort = sortSelect.value as ListSort;
    lsSet("ui.sort", listSort);
    fitSort();
    reloadFromFilters();
    syncReset();
  });

  const stateSelect = el("select", { className: "list-filter__select" }) as HTMLSelectElement;
  for (const [val, label] of [
    ["", "Все состояния"],
    ["active", "Активные (отдача)"],
    ["peers", "Есть пиры"],
    ["idle", "Простаивают"],
    ["incomplete", "Незавершённые"],
    ["migrating", "Переносящиеся"],
    ["error", "С ошибкой"],
    ["engine_offline", "Движок недоступен"],
  ]) {
    const o = el("option", { value: val }, [label]) as HTMLOptionElement;
    o.dataset.base = label;
    if (val === listState) o.selected = true;
    stateSelect.append(o);
  }
  stateSelect.addEventListener("change", () => {
    listState = stateSelect.value as ListState;
    lsSet("ui.state", listState);
    reloadFromFilters();
    syncReset();
  });
  for (const sel of [statusSelect, labelSelect, stateSelect, engineSelect]) {
    const pull = () => void refreshFacets(true);
    sel.addEventListener("pointerdown", pull);
    sel.addEventListener("keydown", (ev) => {
      if (["Enter", " ", "ArrowDown", "ArrowUp", "F4"].includes(ev.key)) pull();
    });
  }

  // Счётчики у вариантов фильтров: B1 (1 720 шт), есть трафик (40 шт), Раздача (8 000 шт)…
  type ListFacets = {
    total: number;
    total_size: number;
    statuses: Record<string, number>;
    labels: Record<string, number>;
    label_sizes: Record<string, number>;
    engines: Record<string, number>;
    engine_sizes: Record<string, number>;
    states: Record<string, number>;
  };
  let facets: ListFacets | null = null;
  let lastFacetsAt = 0;
  let facetsBusy = false;
  let facetsQueued = false;
  let filterTimer: number | undefined;
  function scheduleFilterRefresh(): void {
    window.clearTimeout(filterTimer);
    if (!popoverOpen || document.hidden || !listHost.isConnected) return;
    filterTimer = window.setTimeout(() => {
      if (popoverOpen && !document.hidden && listHost.isConnected) void refreshFacets(true);
    }, Math.max(500, lastFacetsAt + 2000 - Date.now()));
  }
  const fmtCount = (n: number) => ` (${n.toLocaleString("ru-RU")} шт)`;
  const fmtCountSize = (n: number, bytes: number) => {
    const size = bytes >= 1024 ** 4 ? (bytes / 1024 ** 4).toFixed(3) + " TB" : fmtBytes(bytes);
    return ` (${n.toLocaleString("ru-RU")} шт · ${size})`;
  };
  function applyCountsTo(sel: HTMLSelectElement, counts: Record<string, number>): void {
    for (const o of Array.from(sel.options)) {
      const base = o.dataset.base ?? o.textContent ?? "";
      if (o.dataset.nocount === "1") {
        o.textContent = base;
        continue;
      }
      const c = o.value === "" ? facets?.total : (counts[o.value] ?? 0);
      o.textContent = c == null ? base : base + fmtCount(c);
    }
    repaintSelectLabel(sel);
    sel.dispatchEvent(new Event("cselect-sync"));
  }
  // К счётчику добавляем суммарный объём раздач: «b5 (1 659 шт · 12.3 TB)».
  // Вариант «все» (value="") показывает total_size (по всем раздачам).
  function applyCountsSizeTo(
    sel: HTMLSelectElement,
    counts: Record<string, number>,
    sizes: Record<string, number>,
  ): void {
    if (!facets) return;
    for (const o of Array.from(sel.options)) {
      if (o.dataset.group === "1") continue;
      const base = o.dataset.base ?? o.textContent ?? "";
      if (o.value === "") {
        o.textContent = base + fmtCountSize(facets.total, facets.total_size);
      } else {
        o.textContent = base + fmtCountSize(counts[o.value] ?? 0, sizes[o.value] ?? 0);
      }
    }
    repaintSelectLabel(sel);
    sel.dispatchEvent(new Event("cselect-sync"));
  }
  function applyFacetCounts(): void {
    if (!facets) return;
    const statuses = {
      ...facets.statuses,
      disk_queued: (facets.statuses.check_queued ?? 0) + (facets.statuses.migrate_queued ?? 0),
    };
    applyCountsTo(statusSelect, statuses);
    applyCountsTo(stateSelect, facets.states);
    applyCountsSizeTo(labelSelect, facets.labels, facets.label_sizes ?? {});
    applyCountsSizeTo(engineSelect, facets.engines, facets.engine_sizes ?? {});
  }
  async function refreshFacets(force = false): Promise<void> {
    const now = Date.now();
    if (facetsBusy) {
      if (force) facetsQueued = true;
      return;
    }
    if (!force && (popoverOpen || now - lastFacetsAt < 5000)) return;
    window.clearTimeout(filterTimer);
    lastFacetsAt = now;
    facetsBusy = true;
    try {
      facets = await fetchJson<ListFacets>("/torrents/facets", {
        cache: "no-store", signal: AbortSignal.timeout(8000),
      });
      if (!listHost.isConnected) return;
      rememberCatalog(facets);
      syncCatalogFilters();
      // Число раздач и объём сверху берём из того же каталога, что и фильтры.
      if (lastSessionStats) applySessionStats(sessionBarHost, lastSessionStats);
      else fillAllTrays();
    } catch {
      /* счётчики необязательны — молча игнорируем */
    } finally {
      facetsBusy = false;
      const queued = facetsQueued;
      facetsQueued = false;
      if (queued && listHost.isConnected && !document.hidden) void refreshFacets(true);
      else scheduleFilterRefresh();
    }
  }
  refreshListFacets = (force = false) => void refreshFacets(force);

  // Единый сегментированный переключатель вида:
  // Плитка / Карточки / Мини таблица / Таблица.
  const presets: { p: ViewPreset; ic: keyof typeof ICON_PATHS; title: string }[] = [
    { p: "grid", ic: "grid", title: "Плитка" },
    { p: "list", ic: "rows", title: "Карточки" },
    { p: "mini", ic: "list", title: "Мини таблица" },
    { p: "table", ic: "table", title: "Таблица" },
  ];
  const currentPreset = (): ViewPreset => currentViewPreset();
  const segBtns = presets.map((s) => {
    const b = el("button", {
      type: "button",
      className: "view-switch__btn",
      title: s.title,
      "aria-label": s.title,
    }, [icon(s.ic)]) as HTMLButtonElement;
    b.addEventListener("click", () => setPreset(s.p));
    return { p: s.p, b };
  });
  const viewSwitch = el("div", { className: "view-switch", role: "group", "aria-label": "Вид списка" },
    segBtns.map((x) => x.b));
  let bulkBarHost: HTMLElement | undefined;
  const applyView = () => {
    const table = listView === "table";
    listHost.classList.toggle("torrent-list--table", table);
    listHost.classList.toggle("torrent-list--compact", !table && listDensity === "compact");
    listHost.classList.toggle("torrent-list--mini", !table && listDensity === "mini");
    bulkBarHost?.classList.toggle("bulk-bar--stacked", !table);
    // Табличный вид разворачиваем на всю ширину страницы — иначе колонки режутся.
    document.body.classList.toggle("layout-wide", table);
    const active = currentPreset();
    for (const x of segBtns) {
      const on = x.p === active;
      x.b.classList.toggle("is-active", on);
      x.b.setAttribute("aria-pressed", String(on));
    }
  };
  function setPreset(p: ViewPreset): void {
    if (p === currentPreset()) return;
    applyViewPreset(p);
    applyView();
    repaint();
  }

  const bulkPause = el("button", { type: "button", className: "btn btn--sm" }, [icon("pause"), "Пауза"]);
  const bulkResume = el("button", { type: "button", className: "btn btn--sm btn--primary" }, [icon("play"), "Старт"]);
  const bulkDel = el("button", { type: "button", className: "btn btn--sm btn--danger" }, [icon("trash"), "Удалить"]);
  const runBulk = async (path: string) => {
    const ids = [...selectedIds];
    if (ids.length === 0) {
      showToast("Ничего не выбрано", true);
      return;
    }
    const kind: PendingKind | null = path.endsWith("/pause") ? "pause" : path.endsWith("/resume") ? "resume" : null;
    if (kind) markPending(ids, kind);
    try {
      await fetchJson(path, { method: "POST", body: JSON.stringify({ ids }) });
      selectedIds.clear();
      syncBulkBar();
      showToast("Готово");
      void refresh();
    } catch (e) {
      clearPending(ids);
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };
  bulkPause.addEventListener("click", () => void runBulk("/torrents/bulk/pause"));
  bulkResume.addEventListener("click", () => void runBulk("/torrents/bulk/resume"));

  // Метка: тот же комбобокс, что в модалках (нативный select готовых меток + «Новая метка…»).
  // Так всплывающий список совпадает по стилю с селектом движка (оба — нативные select),
  // тогда как прежний <input list=datalist> давал несовместимое нативное меню датализта.
  const bulkLabelCombo = createLabelCombo({ storageKey: "ui.bulkLabel" });
  const bulkLabelBtn = el("button", { type: "button", className: "btn btn--sm" }, [icon("tag"), "Метка"]);
  const applyBulkLabel = async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) {
      showToast("Ничего не выбрано", true);
      return;
    }
    const label = bulkLabelCombo.value().trim();
    try {
      await fetchJson("/torrents/bulk/label", { method: "POST", body: JSON.stringify({ ids, label }) });
      selectedIds.clear();
      syncBulkBar();
      showToast(label ? `Метка «${label}» назначена` : "Метка снята");
      void bulkLabelCombo.refresh();
      void refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };
  bulkLabelBtn.addEventListener("click", () => void applyBulkLabel());
  void bulkLabelCombo.refresh();
  bulkDel.addEventListener("click", async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) {
      showToast("Ничего не выбрано", true);
      return;
    }
    if (!window.confirm(`Удалить ${ids.length} торрент(ов) из списка?`)) return;
    try {
      await fetchJson("/torrents/bulk/delete", { method: "POST", body: JSON.stringify({ ids }) });
      selectedIds.clear();
      syncBulkBar();
      showToast("Удалено");
      void refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  });

  // Массовый перенос: выбираем целевой движок и запускаем перенос каждой выбранной раздачи
  // через штатный per-torrent эндпоинт (transport=auto). Бэкенд сам определяет источник
  // и способ передачи; уже находящиеся на цели / уже переносящиеся — пропускаются.
  const bulkMigrateSelect = el("select", {
    className: "list-filter__select bulk-bar__migrate",
    title: "Целевой движок для переноса",
  }) as HTMLSelectElement;
  bulkMigrateSelect.append(el("option", { value: "" }, ["Перенести на…"]));
  bulkMigrateSelect.disabled = true;
  const bulkMigrateBtn = el("button", { type: "button", className: "btn btn--sm" }, [
    icon("swap"),
    "Перенести",
  ]) as HTMLButtonElement;
  bulkMigrateBtn.disabled = true;
  const bulkTargets = bindMigrationTargets(bulkMigrateSelect, bulkMigrateBtn);
  sessionBarHost.addEventListener("engine-stats", (event) => {
    if (selectedIds.size && !document.hidden) {
      bulkTargets.update((event as CustomEvent<NonNullable<SessionStats["by_engine"]>>).detail);
    }
  });
  const runBulkMigrate = async () => {
    const ids = [...selectedIds];
    const target = bulkMigrateSelect.value;
    if (ids.length === 0) {
      showToast("Ничего не выбрано", true);
      return;
    }
    if (!target) return;
    if (
      !window.confirm(
        `Перенести ${ids.length} раздач(и) на движок «${target}»?\n\n` +
          "Контент копируется на целевой движок; источник удаляется только после " +
          "подтверждённой полной копии.",
      )
    )
      return;
    bulkTargets.setBusy(true);
    try {
      let ok = 0;
      let skipped = 0;
      const errors: string[] = [];
      let idx = 0;
      const worker = async () => {
        while (idx < ids.length) {
          const id = ids[idx++];
          try {
            await postAction(`/torrents/${id}/migrate?engine_id=${encodeURIComponent(target)}`);
            ok += 1;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (/equals source|already migrating/i.test(msg)) skipped += 1;
            else errors.push(`#${id}: ${msg}`);
          }
        }
      };
      // Ограничиваем параллелизм запуска, чтобы не засыпать оркестратор запросами разом.
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, () => worker()));
      const parts = [`запущено: ${ok}`];
      if (skipped) parts.push(`пропущено: ${skipped}`);
      if (errors.length) parts.push(`ошибок: ${errors.length}`);
      showToast(`Перенос на ${target} — ${parts.join(", ")}`, errors.length > 0);
      if (errors.length) console.warn("bulk migrate errors:", errors);
      selectedIds.clear();
      syncBulkBar();
      void refresh();
    } finally {
      // Возвращаем контролы переноса в рабочее состояние. Их отключали на время
      // операции; без восстановления после переноса селект/кнопка оставались
      // disabled, и следующий перенос был недоступен до перезагрузки (F5).
      bulkMigrateSelect.value = "";
      bulkTargets.setBusy(false);
    }
  };
  bulkMigrateBtn.addEventListener("click", () => void runBulkMigrate());

  const fileUploadDeps = (): FileUploadDeps => ({
    apiHeaders,
    fetchJson,
    showToast,
    canWrite,
    el: el as FileUploadDeps["el"],
    icon: icon as FileUploadDeps["icon"],
    field,
    browseCreator: (engineId, path) =>
      fetchJson(`/creator/browse?engine_id=${encodeURIComponent(engineId)}&path=${encodeURIComponent(path)}`),
    listEngines: () => fetchJson<EngineOut[]>("/engines"),
    openCreateTorrent: (engineId, dirPath) =>
      openCreateTorrentDialog(() => void refresh({ afterAdd: true }), { engineId, dirPath }),
  });

  type TbMenuItem = { ic: keyof typeof ICON_PATHS; label: string; run: () => void };
  const makeToolbarMenu = (
    label: string,
    labelIcon: keyof typeof ICON_PATHS,
    items: TbMenuItem[],
    primary: boolean,
  ): HTMLElement => {
    // Меню раскрывается по наведению (CSS :hover). Класс is-open — фолбэк для тач (клик).
    const menu = el("div", { className: "tb-menu" });
    const toggle = el(
      "button",
      {
        type: "button",
        className: `btn btn--sm tb-menu__toggle${primary ? " btn--primary" : ""}`,
        "aria-haspopup": "true",
        "aria-expanded": "false",
      },
      [icon(labelIcon), label, el("span", { className: "tb-menu__caret" }, [icon("chevron-down")])],
    );
    const list = el("div", { className: "tb-menu__list", role: "menu" });
    let listMotion: MotionCtrl | null = null;
    let leaveTimer: ReturnType<typeof setTimeout> | null = null;
    const setOpen = (on: boolean) => {
      const was = menu.classList.contains("is-open");
      if (on === was) return;
      menu.classList.toggle("is-open", on);
      toggle.setAttribute("aria-expanded", on ? "true" : "false");
      if (on) {
        closeOpenProfiles();
        closeOpenTrays();
        document.addEventListener("click", onOutside, true);
        listMotion = openPopPanel(list, listMotion);
      } else {
        document.removeEventListener("click", onOutside, true);
        listMotion = closePopPanel(list, listMotion);
      }
    };
    const closeMenu = () => setOpen(false);
    const onOutside = (ev: Event) => {
      if (!menu.contains(ev.target as Node)) closeMenu();
    };
    for (const it of items) {
      const b = el("button", { type: "button", className: "tb-menu__item", role: "menuitem" }, [
        icon(it.ic),
        it.label,
      ]);
      b.addEventListener("click", () => {
        closeMenu();
        toggle.blur();
        it.run();
      });
      list.append(b);
    }
    // Наведение — только мышью: на тач-экране эмулированный mouseenter открывал меню,
    // а следующий за ним click тут же его закрывал.
    menu.addEventListener("pointerenter", (ev) => {
      if (ev.pointerType !== "mouse") return;
      if (leaveTimer) {
        clearTimeout(leaveTimer);
        leaveTimer = null;
      }
      setOpen(true);
    });
    menu.addEventListener("pointerleave", (ev) => {
      if (ev.pointerType !== "mouse") return;
      leaveTimer = setTimeout(() => setOpen(false), 120);
    });
    toggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setOpen(!menu.classList.contains("is-open"));
    });
    list.hidden = true;
    applyPopProgress(list, 0);
    menu.append(toggle, list);
    return menu;
  };

  const torrentMenuItems: TbMenuItem[] = [
    { ic: "plus", label: "Добавить торрент", run: () => showAddTorrentDialog("/data/b1", onAdded) },
    { ic: "file-plus", label: "Создать торрент", run: () => openCreateTorrentDialog(() => void refresh({ afterAdd: true })) },
    { ic: "upload", label: "Обновить торрент", run: () => showUpdateTorrentDialog(() => refresh({ afterAdd: true })) },
    { ic: "list", label: "Очередь создания", run: () => openCreatorQueueDialog(() => void refresh({ afterAdd: true })) },
  ];
  const torrentMenu = makeToolbarMenu("Торрент", "plus", torrentMenuItems, true);

  const settingsLink = el("button", { type: "button", className: "btn btn--ghost btn--sm" }, [icon("settings"), "Настройки"]);
  settingsLink.addEventListener("click", () => {
    setHashSettings();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });

  const actionsRow = el("div", { className: "app-header__actions" });
  if (canWrite() && uploadFeatureEnabled()) {
    actionsRow.append(
      makeToolbarMenu(
        "Файл",
        "inbox",
        [
          {
            ic: "inbox",
            label: "Загрузить файлы",
            run: () => openFileUploadDialog(fileUploadDeps()),
          },
          {
            ic: "list",
            label: "Очередь загрузок",
            run: () => openUploadQueueDialog(fileUploadDeps()),
          },
        ],
        false,
      ),
    );
  }
  if (canWrite()) actionsRow.append(torrentMenu);
  actionsRow.append(settingsLink, profileControl());
  const headerActions = el("div", { className: "app-header__side" }, [actionsRow, statsDock(metaEl)]);
  const header = el("header", { className: "app-header" }, [
    brandLockup(),
    headerActions,
  ]);

  const resetFilters = el("button", {
    type: "button",
    className: "btn btn--ghost btn--sm filter-chips__reset",
  }, ["Сбросить всё"]);
  resetFilters.addEventListener("click", () => {
    listSearch = "";
    listStatusFilter = "";
    listState = "";
    listSort = "name";
    applyOpenListPrefs();
    for (const k of ["ui.search", "ui.status", "ui.state", "ui.sort"]) lsSet(k, "");
    searchInput.value = "";
    setSearchOpen(false);
    statusSelect.value = "";
    stateSelect.value = "";
    labelSelect.value = listLabelFilter;
    engineSelect.value = listEngineFilter;
    sortSelect.value = "name";
    fitSort();
    closePopover();
    reloadFromFilters();
    syncReset();
  });

  const refreshBtn = refreshIconBtn(() => void refresh());

  // Вторичные фильтры (статус/состояние/метка) спрятаны в поповер — панель остаётся чистой,
  // а активные фильтры показываются «чипсами» под строкой поиска и снимаются в один клик.
  function filterField(title: string, select: HTMLSelectElement) {
    select.setAttribute("aria-label", title);
    // На ПК мышь попадает в контейнер, а не в нативный select. Сам select
    // остаётся доступен клавиатуре и продолжает отображать живые счётчики.
    const trigger = el("div", { className: "filter-trigger" }, [select]);
    trigger.addEventListener("pointerdown", event => {
      if (event.target !== trigger || event.button !== 0) return;
      event.preventDefault();
      void refreshFacets(true);
      enhanceSelect(select);
      selectToggles.get(select)?.();
    });
    return el("div", { className: "filter-popover__field" }, [el("span", {}, [title]), trigger]);
  }
  const popover = el("div", { className: "filter-popover", hidden: "" }, [
    filterField("Статус", statusSelect),
    filterField("Состояние", stateSelect),
    filterField("Метка", labelSelect),
    filterField("Движок", engineSelect),
  ]);
  const filterBadge = el("span", { className: "filter-btn__badge", hidden: "" });
  const filterBtn = el("button", {
    type: "button",
    className: "btn btn--ghost btn--sm filter-btn",
  }, [icon("filter"), el("span", {}, ["Фильтры"]), filterBadge]) as HTMLButtonElement;
  const filterWrap = el("div", { className: "filter-wrap" }, [filterBtn, popover]);

  let popoverOpen = false;
  const onDocClick = (ev: Event) => {
    const t = ev.target as Element;
    // Клик по кастомному списку опций (рисуется в body) — не считаем «снаружи».
    if (t?.closest?.(".cselect-panel")) return;
    if (!filterWrap.contains(ev.target as Node)) closePopover();
  };
  const onEsc = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") closePopover();
  };
  let popoverMotion: MotionCtrl | null = null;
  function closePopover(): void {
    if (!popoverOpen) return;
    popoverOpen = false;
    window.clearTimeout(filterTimer);
    const activeSel = document.querySelector("select.cselect-active");
    if (activeSel && filterWrap.contains(activeSel)) closeActiveCselect?.();
    filterBtn.classList.remove("is-open");
    document.removeEventListener("click", onDocClick);
    document.removeEventListener("keydown", onEsc);
    popoverMotion?.stop();
    popoverMotion = null;
    popover.hidden = true;
    popover.style.pointerEvents = "none";
    popover.style.opacity = "";
    popover.style.transform = "";
  }
  function openPopover(): void {
    const wasHidden = popover.hidden;
    popoverOpen = true;
    void refreshFacets(true);
    if (wasHidden) applyPopProgress(popover, 0);
    popover.hidden = false;
    popover.style.pointerEvents = "auto";
    filterBtn.classList.add("is-open");
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onEsc);
    popoverMotion = playPop(popover, true, popoverMotion);
  }
  filterBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (popoverOpen) closePopover();
    else openPopover();
  });

  const STATUS_LABELS: Record<string, string> = {
    seeding: "Раздача",
    downloading: "Загрузка",
    checking: "Проверка",
    migrating: "Перенос",
    disk_queued: "Очередь",
    paused: "Пауза",
  };
  const STATE_LABELS: Record<string, string> = {
    active: "Активные",
    peers: "Есть пиры",
    idle: "Простаивают",
    incomplete: "Незавершённые",
    migrating: "Переносящиеся",
    error: "С ошибкой",
    engine_offline: "Движок недоступен",
  };
  const makeChip = (text: string, onRemove: () => void): HTMLElement => {
    const chip = el("span", { className: "filter-chip" }, [text]);
    const x = el("button", { type: "button", className: "filter-chip__x", "aria-label": "Убрать" }, ["✕"]);
    x.addEventListener("click", onRemove);
    chip.append(x);
    return chip;
  };

  const chipsRow = el("div", { className: "filter-chips", hidden: "" });

  // syncReset обновляет всё состояние UI фильтров: бейдж на кнопке, чипсы, кнопку сброса.
  function syncReset(): void {
    const count = [listStatusFilter, listState, listLabelFilter, listEngineFilter].filter(Boolean).length;
    filterBadge.hidden = count === 0;
    filterBadge.textContent = String(count);
    filterBtn.classList.toggle("filter-btn--has", count > 0);

    const chips: HTMLElement[] = [];
    if (listStatusFilter) {
      chips.push(
        makeChip(`Статус: ${STATUS_LABELS[listStatusFilter] ?? listStatusFilter}`, () => {
          listStatusFilter = "";
          statusSelect.value = "";
          lsSet("ui.status", "");
          reloadFromFilters();
          syncReset();
        }),
      );
    }
    if (listState) {
      chips.push(
        makeChip(`Состояние: ${STATE_LABELS[listState] ?? listState}`, () => {
          listState = "" as ListState;
          stateSelect.value = "";
          lsSet("ui.state", "");
          reloadFromFilters();
          syncReset();
        }),
      );
    }
    if (listLabelFilter) {
      chips.push(
        makeChip(`Метка: ${listLabelFilter}`, () => {
          listLabelFilter = "";
          labelSelect.value = "";
          lsSet("ui.label", "");
          reloadFromFilters();
          syncReset();
        }),
      );
    }
    if (listEngineFilter) {
      chips.push(
        makeChip(`Движок: ${listEngineFilter}`, () => {
          listEngineFilter = "";
          engineSelect.value = "";
          lsSet("ui.engine", "");
          reloadFromFilters();
          syncReset();
        }),
      );
    }

    const atOpenStart =
      !listSearch &&
      !listStatusFilter &&
      !listState &&
      listSort === "name" &&
      listLabelFilter === getOpenLabel() &&
      listEngineFilter === getOpenEngine();
    chipsRow.replaceChildren(...chips);
    if (!atOpenStart) chipsRow.append(resetFilters);
    chipsRow.hidden = chips.length === 0 && atOpenStart;
  }

  const filters = el("div", { className: "list-controls" }, [
    searchDock,
    el("div", { className: "list-controls__actions" }, [filterWrap, sortSelect, viewSwitch, refreshBtn]),
    labelSuggestions,
  ]);
  applyView();

  // Контекстная панель массовых действий: видна только когда что-то выбрано.
  const bulkCount = el("span", { className: "bulk-bar__count" });
  // Отмена выбора: маленькая иконка-кнопка (закрученная стрелка «↩», как в комбобоксе меток)
  // рядом со счётчиком — привычное место для «сбросить выделение».
  const clearSelBtn = el("button", {
    type: "button",
    className: "btn btn--ghost btn--sm bulk-bar__clear",
    title: "Отменить выбор",
    "aria-label": "Отменить выбор",
  }, ["↩"]);
  clearSelBtn.addEventListener("click", () => {
    selectedIds.clear();
    repaint();
    syncBulkBar();
  });
  const bulkBar = el("div", { className: "bulk-bar" }, [
    el("div", { className: "bulk-bar__row bulk-bar__row--play" }, [
      bulkCount,
      clearSelBtn,
      bulkResume,
      bulkPause,
    ]),
    el("div", { className: "bulk-bar__row bulk-bar__row--meta" }, [
      el("div", { className: "bulk-bar__cluster" }, [bulkLabelCombo.control, bulkLabelBtn]),
      el("div", { className: "bulk-bar__cluster" }, [bulkMigrateSelect, bulkMigrateBtn]),
    ]),
    el("div", { className: "bulk-bar__row bulk-bar__row--danger" }, [
      el("span", { className: "bulk-bar__sep" }),
      bulkDel,
    ]),
  ]);
  const bulkSlot = el("div", { className: "bulk-bar-slot", hidden: "" }, [bulkBar]);
  bulkBarHost = bulkBar;
  applyView();
  let bulkOpen = false;
  let bulkMotion: MotionCtrl | null = null;
  function syncBulkBar(): void {
    const n = selectedIds.size;
    bulkCount.textContent = `Выбрано: ${n}`;
    const show = n > 0;
    if (show !== bulkOpen) {
      if (show) void bulkTargets.refresh();
      bulkOpen = show;
      bulkMotion = playFold(bulkSlot, show, bulkMotion);
    }
  }
  selectionChanged = syncBulkBar;
  syncBulkBar();

  const pager = el("div", { className: "list-pager" });
  pagerHost = pager;

  root.append(
    header,
    sessionBarHost,
    filters,
    chipsRow,
    bulkSlot,
    listHost,
    pager,
  );
  fitSort();
  syncReset();

  syncCatalogFilters();
  const initialStats = lastSessionStats;
  void loadSessionStats().then((s) => {
    // Не подменяем уже полученный кадр WS/SSE более ранним HTTP-снимком.
    if (lastSessionStats !== initialStats || !listHost.isConnected) return;
    if (s) applySessionStats(sessionBarHost, s);
    else sessionBarHost.replaceChildren();
  });

  const startStream = () => startListStream(listRefs, sessionBarHost, () => void refresh());
  listFileRatesUnsub = subscribeFileUploadRates(() => {
    if (lastSessionStats) applySessionStats(sessionBarHost, lastSessionStats);
  });

  const onVisibility = () => {
    if (!listHost.isConnected || parseRoute().view !== "list") return;
    if (document.hidden) {
      window.clearTimeout(filterTimer);
      stopListStream();
      stopListPoll();
    } else {
      if (selectedIds.size) void bulkTargets.refresh();
      void refresh();
      startStream();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  void refresh();
  startStream();
}

async function loadDetail(
  id: number,
  container: HTMLElement,
  metaEl: HTMLElement,
  scheduleNext?: (data: TorrentDetailOut) => void,
): Promise<void> {
  detailAbort?.abort();
  detailAbort = new AbortController();
  const signal = detailAbort.signal;

  try {
    const data = await fetchJson<TorrentDetailOut>(`/torrents/${id}`, { signal });
    if (signal.aborted) return;

    const [filesRes, trackersRes, downloadRes] = await Promise.allSettled([
      fetchJson<TorrentFileOut[]>(`/torrents/${id}/files`, { signal }),
      fetchJson<TorrentTrackerOut[]>(`/torrents/${id}/trackers`, { signal }),
      loadDownloadFeatures(fetchJson),
    ]);
    if (signal.aborted) return;
    const files = filesRes.status === "fulfilled" ? filesRes.value : [];
    const trackers = trackersRes.status === "fulfilled" ? trackersRes.value : [];
    const downloadFeatures = downloadRes.status === "fulfilled" ? downloadRes.value : undefined;

    const active = isActivelyDownloading(data);
    metaEl.replaceChildren(
      el("span", { className: active ? "live-dot" : "live-dot live-dot--paused" }),
      document.createTextNode(`Обновлено ${formatTime(new Date())}`),
    );

    // Не перерисовываем дерево, пока пользователь работает с контролом
    // (открыт выпадающий список движков, ввод метки/лимитов) — иначе он закроется/сбросится.
    const activeEl = document.activeElement as HTMLElement | null;
    if (
      container.childElementCount > 0 &&
      activeEl &&
      container.contains(activeEl) &&
      ["SELECT", "INPUT", "TEXTAREA"].includes(activeEl.tagName)
    ) {
      scheduleNext?.(data);
      return;
    }

    // Пока живёт карточка переноса (её флаг data-active="1") — не пересобираем деталь, иначе
    // виджет пересоздаётся (мигает «Подготовка…») или на фазе finalizing (в БД уже seeding)
    // вместо завершения показался бы селектор движка. Виджет сам снимет флаг по active=false.
    if (
      container.childElementCount > 0 &&
      container.querySelector(".migrate-progress[data-active='1']")
    ) {
      scheduleNext?.(data);
      return;
    }

    const progress = data.runtime?.progress ?? 0;
    const pct = Math.round(progress * 1000) / 10;

    if (container.childElementCount > 0) saveDetailSpoilerStateFromDom(container, id);
    // Пересобираем дерево — снимаем прежнюю WS-подписку на эту раздачу (заведём новую ниже).
    detailWsOff?.();
    detailWsOff = null;
    container.replaceChildren();
    const hero = el("section", { className: "detail-hero panel" });
    const body = el("div", { className: "panel__body" });
    hero.append(body);

    const barFill = el("div", {
      className: `progress__bar${pct >= 100 ? " progress__bar--complete" : ""}`,
      style: `width:${pct}%`,
    });
    const bar = el("div", { className: "progress" }, [barFill]);

    const backRefresh = () => loadDetail(id, container, metaEl, scheduleNext);
    const st = effectiveStatus(data);
    const migrating = isMigrationStatus(data.status);

    let title = data.display_name || `Торрент #${data.id}`;
    if (title.toLowerCase().endsWith(".torrent")) title = title.slice(0, -".torrent".length);

    const titleEl = el("h1", { className: "detail-title" }, [title]);
    const titleWrap = el("div", { className: "detail-title-wrap" }, [titleEl]);
    if (canWrite()) {
      const editBtn = el("button", {
        type: "button",
        className: "btn btn--ghost btn--sm detail-title-edit",
        title: "Переименовать",
        "aria-label": "Переименовать",
      }, [icon("edit")]);
      editBtn.addEventListener("click", () => {
        if (titleWrap.querySelector(".detail-title-pop")) return;
        const input = el("input", {
          type: "text",
          className: "detail-title-input",
          value: data.display_name || "",
        }) as HTMLInputElement;
        const save = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Сохранить"]);
        const cancel = el("button", { type: "button", className: "btn btn--sm" }, ["Отмена"]);
        const editor = el("div", { className: "detail-title-editor detail-title-pop" }, [input, save, cancel]);
        editBtn.disabled = true;
        titleWrap.append(editor);
        input.focus();
        input.select();
        const abort = () => {
          editor.remove();
          editBtn.disabled = false;
        };
        const commit = async () => {
          const v = input.value.trim();
          if (!v) {
            showToast("Название не может быть пустым", true);
            return;
          }
          save.disabled = true;
          cancel.disabled = true;
          try {
            await fetchJson(`/torrents/${id}`, {
              method: "PATCH",
              body: JSON.stringify({ display_name: v }),
            });
            await backRefresh();
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), true);
            save.disabled = false;
            cancel.disabled = false;
          }
        };
        save.addEventListener("click", () => void commit());
        cancel.addEventListener("click", abort);
        input.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") void commit();
          else if (ev.key === "Escape") abort();
        });
      });
      titleWrap.append(editBtn);
    }

    const badgeEl = el("span", { className: badgeClass(st) }, [displayStatusLabel(data)]);
    const checkRateEl = el(
      "span",
      { className: "detail-check-rate", title: "Скорость проверки" },
      [checkRateText(st, data.runtime?.check_rate)],
    );
    const head = el("div", { className: "detail-head" }, [badgeEl, checkRateEl, titleWrap]);

    // Статичные факты — компактной подстрокой, без отдельных боксов.
    const subParts = [`#${data.id}`, `движок ${data.engine_id}`, fmtBytes(data.runtime?.size)];
    const ratioStr = fmtRatio(data.runtime?.ratio);
    if (ratioStr !== "—") subParts.push(`рейтинг ${ratioStr}`);
    if (data.runtime?.added_time) {
      subParts.push(`добавлено ${new Date(data.runtime.added_time * 1000).toLocaleDateString("ru-RU")}`);
    }
    const sub = el("div", { className: "detail-sub" }, [subParts.join("  ·  ")]);

    const pctEl = el("span", { className: "detail-progress__pct" }, [fmtPercent(progress)]);
    const progressWrap = el("div", { className: "detail-progress" });
    progressWrap.append(bar, pctEl);
    if (st === "downloading") {
      const eta = fmtEta(data.runtime?.eta);
      if (eta !== "—") progressWrap.append(el("span", { className: "detail-progress__eta" }, [`ETA ${eta}`]));
    }

    // Живые показатели — чипами; «скачано» только если реально качали.
    const chips = el("div", { className: "detail-chips" });
    const dlChip = statChip(`↓ ${fmtRate(data.runtime?.download_rate)}`, "Скачивание", "dl");
    const ulChip = statChip(`↑ ${fmtRate(data.runtime?.upload_rate)}`, "Отдача", "ul");
    const peersChip = statChip(`${fmtSeeds(data.runtime?.num_seeds)} / ${fmtSeeds(data.runtime?.num_leechers)}`, "Сиды / пиры");
    const uploadedChip = statChip(fmtBytes(data.runtime?.total_uploaded), "Отдано всего");
    chips.append(dlChip, ulChip, peersChip, uploadedChip);
    const dl = data.runtime?.downloaded ?? 0;
    if (dl > 0) chips.append(statChip(fmtBytes(dl), "Скачано всего"));
    if (data.runtime?.private === true) chips.append(statChip("Приватная", "DHT/PEX/LSD выключены"));

    // Тулбар: основное действие (пауза/старт) + проверка/переанонс/скачать .torrent, удаление справа.
    const toolbar = el("div", { className: "detail-toolbar" });
    const toggleBtn = el("button", {
      type: "button",
      className: st === "paused" ? "btn btn--primary" : "btn",
    }, [st === "paused" ? "▶ Старт" : "⏸ Пауза"]);
    const recheckBtn = el("button", { type: "button", className: "btn" }, ["Проверить"]);
    const reannounceBtn = el("button", { type: "button", className: "btn" }, ["Переанонс"]);
    const downloadTorrentBtn = el("button", {
      type: "button",
      className: "btn",
      title: "Скачать .torrent этой раздачи",
    }, ["Скачать торрент"]);
    const delBtn = el("button", { type: "button", className: "btn btn--danger" }, ["Удалить"]);
    const downloadAllBtn = canWrite() && downloadFeatures?.enabled
      ? downloadChoiceButton(
          ["Скачать"],
          "btn",
          Boolean(downloadFeatures.relay_enabled),
          (via) => startTorrentDownload({ fetchJson, showToast }, id, via),
          "Скачать содержимое раздачи: несколько файлов — одним ZIP без сжатия, один файл — как есть",
        )
      : null;

    toggleBtn.addEventListener("click", async () => {
      toggleBtn.disabled = true;
      try {
        markPending(id, st === "paused" ? "resume" : "pause");
        await fetchJson(`/torrents/${id}/${st === "paused" ? "resume" : "pause"}`, { method: "POST" });
        await backRefresh();
      } catch (e) {
        clearPending(id);
        showToast(e instanceof Error ? e.message : String(e), true);
        toggleBtn.disabled = false;
      }
    });
    recheckBtn.addEventListener("click", async () => {
      recheckBtn.disabled = true;
      try {
        markPending(id, "recheck");
        await postAction(`/torrents/${id}/recheck`);
        showToast("Запущена проверка хеша");
        await backRefresh();
      } catch (e) {
        clearPending(id);
        showToast(e instanceof Error ? e.message : String(e), true);
        recheckBtn.disabled = false;
      }
    });
    reannounceBtn.addEventListener("click", async () => {
      reannounceBtn.disabled = true;
      try {
        await postAction(`/torrents/${id}/reannounce`);
        showToast("Переанонс отправлен");
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
      } finally {
        reannounceBtn.disabled = false;
      }
    });
    downloadTorrentBtn.addEventListener("click", async () => {
      downloadTorrentBtn.disabled = true;
      try {
        await downloadSwarmTorrent(id, data.display_name);
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
      } finally {
        downloadTorrentBtn.disabled = false;
      }
    });
    delBtn.addEventListener("click", () => {
      void deleteTorrentWithDialog({ id: data.id, display_name: data.display_name }, () => {
        setHashList();
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
    });
    if (isPendingStatus(st)) {
      // Команда уже отправлена — ждём подтверждения движка, повторный клик не нужен.
      toggleBtn.disabled = true;
      recheckBtn.disabled = true;
    }
    if (st === "engine_offline") {
      for (const b of [toggleBtn, recheckBtn, reannounceBtn]) b.disabled = true;
    }
    if (migrating) {
      for (const b of [toggleBtn, recheckBtn, reannounceBtn]) b.disabled = true;
      // Ждущий слот перенос можно снять удалением; идущий — только через «Отменить перенос».
      if (data.status === "migrating") delBtn.disabled = true;
    }
    toolbar.append(
      toggleBtn,
      recheckBtn,
      reannounceBtn,
      ...(downloadAllBtn ? [downloadAllBtn] : []),
      downloadTorrentBtn,
      el("span", { className: "detail-toolbar__spacer" }),
      delBtn,
    );

    // Метка — редактируемая инлайн (плашка с карандашом, как заголовок).
    const labelWrap = el("div", { className: "detail-label-wrap" });
    const renderLabelView = () => {
      const text = data.label?.trim() || "";
      const chip = el(
        "span",
        { className: `detail-label-chip${text ? "" : " detail-label-chip--empty"}` },
        [text || "Без метки"],
      );
      const children: (string | Node)[] = [chip];
      if (canWrite()) {
        const editBtn = el("button", {
          type: "button",
          className: "btn btn--ghost btn--sm detail-title-edit",
          title: "Изменить метку",
          "aria-label": "Изменить метку",
        }, [icon("edit")]);
        editBtn.addEventListener("click", renderLabelEdit);
        children.push(editBtn);
      }
      labelWrap.replaceChildren(...children);
    };
    const renderLabelEdit = () => {
      const input = el("input", {
        type: "text",
        className: "detail-label-input",
        placeholder: "Без метки",
        value: data.label || "",
      }) as HTMLInputElement;
      const save = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Сохранить"]);
      const cancel = el("button", { type: "button", className: "btn btn--sm" }, ["Отмена"]);
      labelWrap.replaceChildren(
        el("div", { className: "detail-title-editor detail-label-editor" }, [input, save, cancel]),
      );
      input.focus();
      input.select();
      const commit = async () => {
        save.disabled = true;
        cancel.disabled = true;
        try {
          await fetchJson(`/torrents/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ label: input.value.trim() }),
          });
          await backRefresh();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
          save.disabled = false;
          cancel.disabled = false;
        }
      };
      save.addEventListener("click", () => void commit());
      cancel.addEventListener("click", renderLabelView);
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") void commit();
        else if (ev.key === "Escape") renderLabelView();
      });
    };
    renderLabelView();
    head.append(labelWrap);

    const manageCard = (heading: string, node: HTMLElement) =>
      el("div", { className: "manage-card" }, [
        el("div", { className: "manage-card__title" }, [heading]),
        node,
      ]);

    const manage = el("div", { className: "detail-manage" }, [
      manageCard("Лимиты скорости", buildLimitsForm(data, () => void backRefresh())),
      manageCard("Приватный режим", buildPrivateRow(data, () => void backRefresh())),
      manageCard("Перенести на движок", buildMigrateRow(data, () => void backRefresh())),
    ]);

    // Технические подробности — в сворачиваемом блоке (папка, hash, magnet).
    const detailsContent = el("div", { className: "details-block__content" });
    const dlist = el("dl", { className: "def-list" });
    const defRow = (k: string, v: string) => dlist.append(el("dt", {}, [k]), el("dd", {}, [v]));
    defRow("Папка", data.save_path || "—");
    defRow("Info hash", data.info_hash || "—");
    defRow("Состояние lt", data.runtime ? (data.runtime.lt_state ?? data.runtime.runtime_status ?? "—") : "—");
    detailsContent.append(dlist);
    if (data.magnet_uri) {
      const pre = el("pre", { className: "def-list__magnet" });
      pre.textContent = data.magnet_uri;
      detailsContent.append(pre);
    }
    const metaBlock = buildDetailsSpoiler("Подробности", detailsContent);
    applyDetailSpoilerState(metaBlock, id, "meta");

    body.append(head, sub, progressWrap, chips);
    if (canWrite()) body.append(toolbar, manage);
    body.append(
      buildFilesSpoiler(files, id, () => void backRefresh(), downloadFeatures),
      buildTrackersSpoiler(trackers, id, () => void backRefresh()),
      buildPeersSpoiler(data.peer_list ?? [], id),
      metaBlock,
    );
    container.append(hero);

    // WS (Фаза 7, WS-4): живые поля раздачи приходят пушем torrent:{id} (бэкенд — адресный
    // пуллер ws_pollers). Обновляем узлы на месте, без пересборки дерева. Полная пересборка
    // (структура: пиры/файлы/трекеры) остаётся редким бэкстопом-поллингом.
    const setChip = (chip: HTMLElement, text: string) => {
      const v = chip.querySelector(".stat-chip__value");
      if (v) v.textContent = text;
    };
    const applyLive = (rt: RuntimeOut | null | undefined, status?: string) => {
      if (!document.body.contains(badgeEl)) return;
      data.runtime = rt ?? null;
      if (status) data.status = status;
      const stLive = effectiveStatus(data);
      badgeEl.className = badgeClass(stLive);
      badgeEl.textContent = displayStatusLabel(data);
      const prog = data.runtime?.progress ?? 0;
      const pctNum = Math.round(prog * 1000) / 10;
      barFill.className = `progress__bar${pctNum >= 100 ? " progress__bar--complete" : ""}`;
      barFill.style.width = `${pctNum}%`;
      pctEl.textContent = fmtPercent(prog);
      checkRateEl.textContent = checkRateText(stLive, data.runtime?.check_rate);
      setChip(dlChip, `↓ ${fmtRate(data.runtime?.download_rate)}`);
      setChip(ulChip, `↑ ${fmtRate(data.runtime?.upload_rate)}`);
      setChip(peersChip, `${fmtSeeds(data.runtime?.num_seeds)} / ${fmtSeeds(data.runtime?.num_leechers)}`);
      setChip(uploadedChip, fmtBytes(data.runtime?.total_uploaded));
    };
    detailWsOff = wsSubscribe(`torrent:${id}`, (msg) => {
      const d = msg.data as { runtime?: RuntimeOut | null; status?: string } | undefined;
      if (d && !migrating) applyLive(d.runtime, d.status);
    });

    scheduleNext?.(data);
  } catch (e) {
    if (signal.aborted) return;
    showToast(e instanceof Error ? e.message : String(e), true);
  }
}

function scheduleDetailPoll(
  id: number,
  container: HTMLElement,
  metaEl: HTMLElement,
  data: TorrentDetailOut,
): void {
  if (detailPollTimer !== null) clearTimeout(detailPollTimer);
  const ms = pickDetailPollMs(data);
  if (ms <= 0) return;
  const r = parseRoute();
  if (r.view !== "detail" || r.id !== id) return;
  detailPollTimer = setTimeout(() => {
    void loadDetail(id, container, metaEl, (next) => scheduleDetailPoll(id, container, metaEl, next));
  }, ms);
}

function mountDetailShell(root: HTMLElement, id: number): void {
  const metaEl = el("div", { className: "app-header__meta" });
  const main = el("div", { className: "detail-body" });

  const back = backButton();
  back.addEventListener("click", (ev) => {
    ev.preventDefault();
    setHashList();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });

  root.append(
    back,
    el("header", { className: "app-header" }, [
      el("div", {}, [el("h1", {}, ["Торрент"]), el("p", { className: "field__hint" }, [`#${id}`])]),
      el("div", { className: "app-header__side" }, [
        el("div", { className: "app-header__actions" }, [profileControl()]),
        metaEl,
      ]),
    ]),
    main,
  );

  const run = () =>
    loadDetail(id, main, metaEl, (data) => scheduleDetailPoll(id, main, metaEl, data));

  document.addEventListener("visibilitychange", () => {
    if (parseRoute().view !== "detail") return;
    if (!document.hidden) void run();
    else if (detailPollTimer !== null) {
      clearTimeout(detailPollTimer);
      detailPollTimer = null;
    }
  });

  void run();
}

const HEALTH_STATUS_LABEL: Record<HealthStatus, string> = {
  ok: "Норма",
  warn: "Внимание",
  down: "Сбой",
};
const HEALTH_OVERALL_LABEL: Record<HealthStatus, string> = {
  ok: "Все системы в норме",
  warn: "Есть предупреждения",
  down: "Обнаружен сбой",
};

function fmtBuildTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function healthCard(c: HealthComponent): HTMLElement {
  const card = el("div", { className: `health-card health-card--${c.status}` });
  const shell = el("div", { className: "health-card__shell" });
  const body = el("div", { className: "health-card__body" });
  const label = el("div", { className: "health-card__label" }, [
    el("span", { className: `health-dot health-dot--${c.status}` }),
    el("span", { className: "health-card__name" }, [c.name]),
  ]);
  if (c.kind === "engine" && c.tls) {
    label.append(el("span", { className: "health-card__tag", title: "Шифрованное соединение" }, ["TLS"]));
  }
  const head = el("div", { className: "health-card__head" }, [label]);
  if (typeof c.latency_ms === "number") {
    head.append(el("span", { className: "health-card__latency" }, [`${c.latency_ms} мс`]));
  }
  body.append(head);
  body.append(el("div", { className: "health-card__status" }, [HEALTH_STATUS_LABEL[c.status]]));
  if (c.detail) body.append(el("div", { className: "health-card__detail" }, [c.detail]));
  if (c.version) {
    body.append(
      el("div", { className: "health-card__ver", title: c.built_at ? `Собрано ${fmtBuildTime(c.built_at)}` : "" }, [
        `v${c.version}${c.built_at ? ` · ${fmtBuildTime(c.built_at)}` : ""}`,
      ]),
    );
  }
  shell.append(body);
  if (c.kind === "engine") card.classList.add("engine-target");
  card.classList.add("health-card--clickable");
  card.setAttribute("role", "button");
  card.setAttribute("tabindex", "0");
  card.title = "Подробнее · " + c.name;
  card.dataset.component = c.kind + ":" + c.id;
  card.setAttribute("aria-haspopup", "dialog");
  const open = () => showEngineDetailModal(c.engine_id ?? c.id, c.name, c);
  card.addEventListener("click", open);
  card.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      open();
    }
  });
  card.append(shell);
  return card;
}

type AlertItem = { id: string; severity: string; title: string; message: string };
type AlertsOut = { generated_at: string; count: number; critical: number; alerts: AlertItem[] };

function mountAlertsPanel(): HTMLElement {
  const panel = el("section", { className: "panel" });
  const head = el("div", { className: "panel__head panel__head--with-action" }, ["Уведомления"]);
  panel.append(head);

  const body = el("div", { className: "panel__body" });
  const list = el("div", { className: "alerts-list" }, ["Проверка…"]);
  body.append(list);
  panel.append(body);

  let busy = false;
  let timer: number | null = null;
  const load = async () => {
    if (busy) return;
    busy = true;
    try {
      const data = await fetchJson<AlertsOut>("/alerts");
      if (parseRoute().view !== "settings") return;
      list.replaceChildren();
      if (data.alerts.length === 0) {
        list.append(el("div", { className: "alerts-empty" }, ["✓ Активных уведомлений нет"]));
      } else {
        for (const a of data.alerts) {
          const sev = a.severity === "critical" ? "crit" : "warn";
          list.append(
            el("div", { className: `alert-row alert-row--${sev}` }, [
              el("span", { className: `alert-badge alert-badge--${sev}` }, [
                a.severity === "critical" ? "критично" : "внимание",
              ]),
              el("div", { className: "alert-text" }, [
                el("span", { className: "alert-title" }, [a.title]),
                el("span", { className: "alert-msg" }, [a.message]),
              ]),
            ]),
          );
        }
      }
    } catch (e) {
      list.replaceChildren(el("div", { className: "alerts-empty" }, [e instanceof Error ? e.message : String(e)]));
    } finally {
      busy = false;
      if (timer !== null) clearTimeout(timer);
      if (parseRoute().view === "settings" && !document.hidden) {
        timer = window.setTimeout(() => void load(), 30000);
      }
    }
  };
  head.append(refreshIconBtn(() => void load()));
  void load();
  return panel;
}

type SysFs = { mount: string; total: number; used: number; free: number; pct: number | null };
type SysContainer = {
  name: string;
  full: string;
  cpu_pct?: number;
  mem_bytes?: number;
  io_read_bps?: number;
  io_write_bps?: number;
};
type SystemOut = {
  generated_at: string;
  available: boolean;
  reason?: string;
  host?: {
    cpu_pct: number | null;
    cpu_cores: number | null;
    load1: number | null;
    load5: number | null;
    load15: number | null;
    mem_total: number | null;
    mem_used: number | null;
    mem_pct: number | null;
    disk_read_bps: number;
    disk_write_bps: number;
    filesystems: SysFs[];
  };
  containers?: SysContainer[];
};

function sysStat(label: string, value: string, sub?: string): HTMLElement {
  return el("div", { className: "sys-stat" }, [
    el("span", { className: "sys-stat__label" }, [label]),
    el("span", { className: "sys-stat__value" }, [value]),
    ...(sub ? [el("span", { className: "sys-stat__sub" }, [sub])] : []),
  ]);
}

function meterBar(pct: number | null): HTMLElement {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  const tone = p >= 90 ? "crit" : p >= 75 ? "warn" : "ok";
  const fill = el("span", { className: `meter__fill meter__fill--${tone}` });
  fill.style.width = `${p}%`;
  return el("span", { className: "meter" }, [fill]);
}

function mountSystemPanel(resources: HTMLElement): HTMLElement {
  const resourceGroup = (label: string) => {
    const body = el("div", { className: "settings-resource-body" });
    const group = el("details", {}, [el("summary", {}, [label]), body]);
    resources.append(group);
    return { group, body };
  };
  const disks = resourceGroup("Файловые системы");
  const containers = resourceGroup("Контейнеры");
  const panel = el("section", { className: "panel" });
  const head = el("div", { className: "panel__head panel__head--with-action" }, ["Нагрузка системы"]);
  panel.append(head);

  const body = el("div", { className: "panel__body" });
  const content = el("div", { className: "sys-content" }, ["Загрузка…"]);
  body.append(content);
  panel.append(body);

  let busy = false;
  let timer: number | null = null;

  const paint = (d: SystemOut) => {
    content.replaceChildren();
    resources.hidden = true;
    if (!d.available || !d.host) {
      content.append(
        el("div", { className: "sys-empty" }, [
          "Метрики недоступны. Подними стек наблюдаемости: ",
          el("code", {}, ["docker compose … -f docker-compose.observability.yml up -d"]),
          ...(d.reason ? [el("div", { className: "sys-empty__reason" }, [d.reason])] : []),
        ]),
      );
      return;
    }
    const h = d.host;
    const grid = el("div", { className: "sys-grid" });
    grid.append(
      sysStat(
        "CPU",
        fmtPercentRaw(h.cpu_pct),
        h.cpu_cores ? `${h.cpu_cores} ядер` : undefined,
      ),
      sysStat(
        "Load avg",
        `${(h.load1 ?? 0).toFixed(2)}`,
        `5м ${(h.load5 ?? 0).toFixed(2)} · 15м ${(h.load15 ?? 0).toFixed(2)}`,
      ),
      sysStat(
        "RAM",
        fmtPercentRaw(h.mem_pct),
        `${fmtBytes(h.mem_used)} / ${fmtBytes(h.mem_total)}`,
      ),
      sysStat("Диск I/O", `↓ ${fmtRate(h.disk_read_bps)}`, `↑ ${fmtRate(h.disk_write_bps)}`),
    );
    for (const [index, pct] of [[0, h.cpu_pct], [2, h.mem_pct]] as const) {
      const value = grid.children[index].querySelector<HTMLElement>(".sys-stat__value");
      if (value && pct != null) {
        value.classList.add("load-ring");
        value.style.setProperty("--load", Math.min(100, Math.max(0, pct)) + "%");
      }
    }
    content.append(grid);

    if (h.filesystems.length > 0) {

      const fsWrap = el("div", { className: "sys-fs" });
      for (const fs of h.filesystems) {
        fsWrap.append(
          el("div", { className: "sys-fs__row" }, [
            el("span", { className: "sys-fs__mount" }, [fs.mount]),
            meterBar(fs.pct),
            el("span", { className: "sys-fs__num" }, [
              `${fmtBytes(fs.used)} / ${fmtBytes(fs.total)} (${fs.pct ?? 0}%)`,
            ]),
          ]),
        );
      }
      disks.body.replaceChildren(fsWrap);
    }

    if (d.containers && d.containers.length > 0) {

      const table = el("table", { className: "sys-table" });
      table.append(
        el("thead", {}, [
          el("tr", {}, [
            el("th", {}, ["Контейнер"]),
            el("th", {}, ["CPU"]),
            el("th", {}, ["RAM"]),
            el("th", {}, ["I/O ↓"]),
            el("th", {}, ["I/O ↑"]),
          ]),
        ]),
      );
      const tbody = el("tbody");
      for (const c of d.containers) {
        tbody.append(
          el("tr", {}, [
            el("td", {}, [c.name]),
            el("td", {}, [c.cpu_pct != null ? `${c.cpu_pct}%` : "—"]),
            el("td", {}, [fmtBytes(c.mem_bytes)]),
            el("td", {}, [fmtRate(c.io_read_bps)]),
            el("td", {}, [fmtRate(c.io_write_bps)]),
          ]),
        );
      }
      table.append(tbody);
      containers.body.replaceChildren(table);
    }
    disks.group.hidden = !h.filesystems.length;
    containers.group.hidden = !d.containers?.length;
    resources.hidden = disks.group.hidden && containers.group.hidden;
  };

  const load = async () => {
    if (busy) return;
    busy = true;
    try {
      const data = await fetchJson<SystemOut>("/system");
      if (parseRoute().view !== "settings") return;
      paint(data);
    } catch (e) {
      resources.hidden = true;
      content.replaceChildren(el("div", { className: "sys-empty" }, [e instanceof Error ? e.message : String(e)]));
    } finally {
      busy = false;
      if (timer !== null) clearTimeout(timer);
      if (parseRoute().view === "settings" && !document.hidden) {
        timer = window.setTimeout(() => void load(), 10000);
      }
    }
  };
  head.append(refreshIconBtn(() => void load()));
  void load();
  return panel;
}

function fmtPercentRaw(v: number | null | undefined): string {
  if (typeof v !== "number" || Number.isNaN(v)) return "—";
  return `${v.toFixed(1)}%`;
}

let webBuildTime: string | null = null;
let webBuildTimeFetched = false;

async function ensureWebBuildTime(): Promise<void> {
  if (webBuildTimeFetched) return;
  webBuildTimeFetched = true;
  try {
    const res = await fetch("/BUILD_TIME", { cache: "no-store" });
    if (res.ok && !res.headers.get("content-type")?.includes("text/html")) {
      webBuildTime = (await res.text()).trim() || null;
    }
  } catch {
    /* статика может отсутствовать в dev — версии достаточно */
  }
}

function mountHealthPanel(enginePanel: HTMLElement): HTMLElement {
  const panel = el("section", { className: "panel" });
  const head = el("div", { className: "panel__head panel__head--with-action" }, ["Состояние сервисов"]);
  panel.append(head);

  const body = el("div", { className: "panel__body" });
  const banner = el("div", { className: "health-banner health-banner--loading" });
  const meta = el("div", { className: "health-meta" }, ["Проверка…"]);
  const grid = el("div", { className: "health-grid" });
  body.append(banner, grid, meta);
  panel.append(body);

  let busy = false;

  const paint = (data: HealthFull) => {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.component : null;
    const core = data.components.filter(c => c.kind === "core");
    const engines = data.components.filter(c => c.kind === "engine");
    const overall = data.status === "degraded" ? "warn" : data.status;
    const issue = engines.find(c => c.status === "down") ?? engines.find(c => c.status === "warn");
    const label = issue && core.every(c => c.status === "ok")
      ? issue.name + (issue.status === "down" ? " недоступен" : " · предупреждение")
      : HEALTH_OVERALL_LABEL[overall];
    const track = el("span", { className: "engine-track" });
    for (const c of engines) {
      const title = [c.name, HEALTH_STATUS_LABEL[c.status], c.detail].filter(Boolean).join(" · ");
      track.append(el("span", {
        className: "engine-track__mark engine-track__mark--" + c.status,
        title, role: "img", "aria-label": title,
      }));
    }
    // Движок может отвечать на health, но иметь предупреждение по BT-порту.
    const online = engines.filter(c => c.status === "ok" || (c.status === "warn" && c.latency_ms != null)).length;
    banner.className = "health-banner health-banner--" + overall;
    banner.replaceChildren(
      el("span", { className: "health-banner__text" }, [
        el("span", { className: "health-dot health-dot--" + overall }), label,
      ]),
      el("span", { className: "health-banner__engines" }, [
        track,
        el("span", { className: "health-banner__count" }, [
          el("strong", {}, [online + "/" + engines.length]), " движков онлайн",
        ]),
      ]),
    );
    const webComp: HealthComponent = {
      id: "web",
      name: "Веб-интерфейс",
      kind: "core",
      status: "ok",
      detail: "Загружен в браузере",
      version: WEB_VERSION,
      built_at: webBuildTime,
    };
    grid.replaceChildren();
    grid.append(el("div", { className: "health-grid__label" }, ["Ядро"]));
    const coreRow = el("div", { className: "health-cards" });
    for (const c of core) coreRow.append(healthCard(c));
    coreRow.append(healthCard(webComp));
    grid.append(coreRow);
    enginePanel.hidden = !engines.length;
    if (engines.length > 0) {
      const engRow = el("div", { className: "health-cards" });
      for (const c of engines) engRow.append(healthCard(c));
      enginePanel.replaceChildren(
        el("div", { className: "panel__head" }, ["Движки"]),
        el("div", { className: "panel__body" }, [engRow]),
      );
    }
    if (focused) focusHealthCard(focused);
    meta.replaceChildren(
      el("span", { className: "live-dot" }),
      document.createTextNode(`Обновлено ${formatTime(new Date())}`),
    );
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const data = await fetchJson<HealthFull>("/health/full");
      if (parseRoute().view !== "settings") return;
      paint(data);
    } catch (e) {
      banner.className = "health-banner health-banner--down";
      banner.replaceChildren(
        el("span", { className: "health-dot health-dot--down" }),
        el("span", { className: "health-banner__text" }, ["Не удалось получить статус"]),
      );
      meta.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
      if (settingsHealthTimer !== null) clearTimeout(settingsHealthTimer);
      if (parseRoute().view === "settings" && !document.hidden) {
        // При живом WS канал engines пушит health сам — поллинг реже (бэкстоп).
        settingsHealthTimer = setTimeout(() => void tick(), wsAvailable() ? 20000 : 5000);
      }
    }
  };

  head.append(refreshIconBtn(() => void tick()));
  void ensureWebBuildTime().then(() => void tick());
  // WS (Фаза 7, WS-4): health движков/ядра пушем через канал engines (бэкенд — ws_pollers).
  settingsEnginesUnsub?.();
  settingsEnginesUnsub = wsSubscribe("engines", (msg) => {
    if (parseRoute().view !== "settings") return;
    const d = msg.data as HealthFull | undefined;
    if (d && Array.isArray(d.components)) paint(d);
  });
  return panel;
}

async function loadMe(): Promise<void> {
  try {
    const me = await fetchJson<MeOut>("/auth/me");
    currentMe = me;
    currentRole = me.role;
  } catch {
    currentMe = null;
    currentRole = null;
  }
}

async function loginWithPassword(username: string, password: string): Promise<void> {
  const res = await fetch(`${API}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    let msg = "неверный логин или пароль";
    try {
      const b = (await res.json()) as { error?: { message?: string } };
      if (b.error?.message) msg = b.error.message;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  const data = (await res.json()) as { token: string };
  setApiKey(data.token);
}

const CREATE_POLL_MS = 1500;
const TERMINAL_CREATE_STATUSES = new Set(["completed", "failed", "cancelled"]);

async function downloadBlobAsFile(res: Response, filename: string): Promise<void> {
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function downloadSwarmTorrent(torrentId: number, displayName: string): Promise<void> {
  const res = await fetch(`${API}/torrents/${torrentId}/torrent-file`, {
    headers: apiHeaders(false),
  });
  if (res.status === 409) {
    throw new Error("Нет .torrent-файла у этой раздачи — возможно, она добавлена по magnet и метаданные ещё не получены");
  }
  await throwIfNotOk(res);
  let name = (displayName || `torrent-${torrentId}`).trim();
  if (name.toLowerCase().endsWith(".torrent")) name = name.slice(0, -".torrent".length);
  await downloadBlobAsFile(res, `${name || `torrent-${torrentId}`}.torrent`);
}

async function downloadCreatedTorrent(task: CreatorTaskOut): Promise<void> {
  const res = await fetch(`${API}/creator/tasks/${task.engine_id}/${task.id}/download`, {
    headers: apiHeaders(false),
  });
  await throwIfNotOk(res);
  await downloadBlobAsFile(res, `${task.name || "torrent"}.torrent`);
}

/** Сообщение движка уже содержит «41%» — не дописывать те же скобки. */
function creatorProgressLabel(message: string, progress: number): string {
  if (message.includes(`${progress}%`)) return message;
  return `${message} (${progress}%)`;
}

function openCreateTorrentDialog(
  onSeeded: () => void,
  preset?: { engineId: string; dirPath: string },
): void {
  const overlay = el("div", { className: "modal-overlay" });
  const dialog = el("div", {
    className: "modal-dialog modal-dialog--wide",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "create-dialog-title",
  });

  let engines: EngineOut[] = [];
  let currentEngine = "";
  let currentPath = "";
  const selected = new Set<string>();
  // Если пришли из очереди загрузок — сразу выбрать каталог (не файл).
  const presetEngineId = preset?.engineId ?? "";
  const presetDirAbs = (preset?.dirPath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");

  const engineSelect = el("select", { className: "list-filter__select" }) as HTMLSelectElement;
  const breadcrumb = el("div", { className: "creator-breadcrumb" });
  const listBox = el("div", { className: "creator-browser" });
  const selectionInfo = el("span", { className: "field__hint" }, ["Ничего не выбрано"]);

  const labelCombo = createLabelCombo({ storageKey: "ui.createLabel" });
  const nameInput = el("input", { type: "text", placeholder: "Название (только для одиночного)" }) as HTMLInputElement;

  const modeSeed = el("input", { type: "radio", name: "create-mode", value: "seed" }) as HTMLInputElement;
  const modeDownload = el("input", { type: "radio", name: "create-mode", value: "download" }) as HTMLInputElement;
  modeDownload.checked = true;
  const modeRow = el("div", { className: "creator-modes" }, [
    el("label", {}, [modeDownload, " Только создать (.torrent)"]),
    el("label", {}, [modeSeed, " Создать и раздавать"]),
  ]);
  // Метка и название — только для режима «Создать и раздавать».
  const seedFields = el("div", { className: "creator-seed-fields" }, [
    field("Метка", labelCombo.control, "Выберите готовую или «Новая метка…» для своей"),
    field("Название", nameInput),
  ]);
  void labelCombo.refresh();
  const syncModeFields = () => {
    seedFields.hidden = !modeSeed.checked;
  };
  modeSeed.addEventListener("change", syncModeFields);
  modeDownload.addEventListener("change", syncModeFields);
  syncModeFields();

  const episodeCheck = el("input", { type: "checkbox" }) as HTMLInputElement;
  const episodeRow = el("label", { className: "creator-check" }, [episodeCheck, " Проверять последовательность серий"]);

  const progressBox = el("div", { className: "creator-progress" });

  const createBtn = el("button", { type: "button", className: "btn btn--primary" }, ["Создать"]);

  const updateSelectionInfo = () => {
    selectionInfo.textContent =
      selected.size === 0 ? "Ничего не выбрано" : `Выбрано: ${selected.size}`;
    createBtn.disabled = selected.size === 0;
  };

  const renderBreadcrumb = () => {
    fillCreatorCrumbs({
      host: breadcrumb,
      el: el as ElFn,
      icon: icon as IconFn,
      path: currentPath,
      onGo: (path) => void navigate(path),
    });
  };

  const renderItems = (items: CreatorBrowseItem[]) => {
    listBox.replaceChildren();
    if (items.length === 0) {
      listBox.append(el("div", { className: "creator-empty" }, ["Пусто"]));
      staggerIn(listBox.children);
      return;
    }
    for (const item of items) {
      listBox.append(
        creatorBrowseRow({
          el: el as ElFn,
          icon: icon as IconFn,
          name: item.name,
          isDir: item.is_dir,
          sizeText: item.is_dir ? undefined : fmtBytes(item.size),
          checked: selected.has(item.path),
          onCheck: (on) => {
            if (on) selected.add(item.path);
            else selected.delete(item.path);
            updateSelectionInfo();
          },
          onOpen: item.is_dir ? () => void navigate(item.path) : undefined,
        }),
      );
    }
    staggerIn(listBox.children);
  };

  const navigate = async (path: string, fallbackToRoot = false) => {
    currentPath = path;
    renderBreadcrumb();
    listBox.replaceChildren(el("div", { className: "creator-empty" }, ["Загрузка…"]));
    try {
      const items = await fetchJson<CreatorBrowseItem[]>(
        `/creator/browse?engine_id=${encodeURIComponent(currentEngine)}&path=${encodeURIComponent(path)}`,
      );
      renderItems(items);
    } catch (e) {
      if (fallbackToRoot && path !== "") {
        await navigate("");
        return;
      }
      listBox.replaceChildren(
        el("div", { className: "creator-empty" }, [e instanceof Error ? e.message : String(e)]),
      );
    }
  };

  // Папка контента движка внутри его SEEDING_DATA_ROOT (напр. /data/a1 → "a1"),
  // чтобы сразу открывать её, а не корень /data со служебными каталогами.
  const engineSubdir = (id: string): string => {
    const eng = engines.find((e) => e.id === id);
    const prefix = (eng?.storage_prefix ?? "").replace(/\/+$/, "");
    return prefix.split("/").pop() ?? "";
  };

  engineSelect.addEventListener("change", () => {
    currentEngine = engineSelect.value;
    selected.clear();
    updateSelectionInfo();
    void navigate(engineSubdir(currentEngine), true);
  });

  let dismiss: () => Promise<void> = async () => {
    overlay.remove();
  };
  const finish = () => {
    document.removeEventListener("keydown", onKey);
    void dismiss();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") finish();
  };
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) finish();
  });
  document.addEventListener("keydown", onKey);

  createBtn.addEventListener("click", async () => {
    const paths = [...selected];
    if (paths.length === 0) return;
    const mode = (modeSeed.checked ? "seed" : "download") as CreateMode;
    const skipEpisode = !episodeCheck.checked;
    createBtn.disabled = true;
    progressBox.replaceChildren();
    let anyFailed = false;

    await Promise.all(
      paths.map(async (sourcePath) => {
        const row = el("div", { className: "creator-task" });
        const label = el("span", { className: "creator-task__name" }, [sourcePath]);
        const status = el("span", { className: "creator-task__status" }, ["Постановка в очередь…"]);
        row.append(label, status);
        progressBox.append(row);
        try {
          const created = await fetchJson<CreatorTaskOut>("/creator/tasks", {
            method: "POST",
            body: JSON.stringify({
              engine_id: currentEngine,
              source_path: sourcePath,
              skip_episode_check: skipEpisode,
            }),
          });
          const poll = async () => {
            for (;;) {
              const task = await fetchJson<CreatorTaskOut>(
                `/creator/tasks/${created.engine_id}/${created.id}`,
              );
              status.textContent = creatorProgressLabel(task.message, task.progress);
              if (TERMINAL_CREATE_STATUSES.has(task.status)) return task;
              await new Promise((r) => setTimeout(r, CREATE_POLL_MS));
            }
          };
          const task = await poll();
          if (task.status !== "completed") {
            anyFailed = true;
            status.textContent = `✗ ${task.message}`;
            row.classList.add("creator-task--fail");
            return;
          }
          if (mode === "download") {
            status.textContent = "✓ Готово";
            const dl = el("button", { type: "button", className: "btn btn--sm btn--primary creator-task__btn" }, [
              icon("download"),
              "Скачать",
            ]);
            dl.addEventListener("click", () => {
              downloadCreatedTorrent(task).catch((e) =>
                showToast(e instanceof Error ? e.message : String(e), true),
              );
            });
            row.append(dl);
          } else {
            const seeded = await fetchJson<TorrentOut & {
              catalog_note?: string;
              catalog_warn?: boolean;
            }>(`/creator/tasks/${task.engine_id}/${task.id}/seed`, {
              method: "POST",
              body: JSON.stringify({
                label: labelCombo.value(),
                display_name: paths.length === 1 ? nameInput.value.trim() : "",
              }),
            });
            status.textContent = seeded.catalog_note
              ? `✓ На раздаче. ${seeded.catalog_note}`
              : "✓ Создан и поставлен на раздачу";
            if (seeded.catalog_warn) {
              anyFailed = true;
              row.classList.add("creator-task--fail");
            }
          }
          row.classList.add("creator-task--ok");
        } catch (e) {
          anyFailed = true;
          status.textContent = `✗ ${e instanceof Error ? e.message : String(e)}`;
          row.classList.add("creator-task--fail");
        }
      }),
    );

    showToast(anyFailed ? "Завершено с ошибками" : "Готово", anyFailed);
    if (mode === "seed") onSeeded();
    createBtn.disabled = false;
    selected.clear();
    updateSelectionInfo();
    void navigate(currentPath);
  });

  dialog.append(
    modalHead("Создать торрент", "create-dialog-title", finish),
    field("Диск (движок)", engineSelect),
    el("div", { className: "creator-picker" }, [breadcrumb, listBox]),
    el("div", { className: "creator-selection" }, [selectionInfo]),
    modeRow,
    episodeRow,
    seedFields,
    progressBox,
    (() => {
      const actions = el("div", { className: "modal-actions modal-actions--row" });
      actions.append(createBtn);
      return actions;
    })(),
  );
  overlay.append(dialog);
  dismiss = presentModal(overlay);

  createBtn.disabled = true;
  void (async () => {
    try {
      engines = await fetchJson<EngineOut[]>("/engines");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
      return;
    }
    engineSelect.replaceChildren();
    for (const eng of engines) {
      engineSelect.append(el("option", { value: eng.id }, [`${eng.id} (${eng.storage_prefix})`]));
    }
    if (engines.length > 0) {
      const presetEng =
        presetEngineId && engines.some((e) => e.id === presetEngineId)
          ? presetEngineId
          : engines[0].id;
      currentEngine = presetEng;
      engineSelect.value = currentEngine;
      let startPath = engineSubdir(currentEngine);
      if (presetDirAbs) {
        const prefix = (engines.find((e) => e.id === currentEngine)?.storage_prefix ?? "")
          .replace(/\\/g, "/")
          .replace(/\/+$/, "");
        const base = engineSubdir(currentEngine);
        const dataRoot = prefix.endsWith("/" + base)
          ? prefix.slice(0, -(base.length + 1))
          : prefix.replace(/\/[^/]+$/, "");
        if (presetDirAbs === prefix || presetDirAbs.startsWith(prefix + "/")) {
          const rel = presetDirAbs === prefix ? base : `${base}${presetDirAbs.slice(prefix.length)}`;
          startPath = rel.replace(/^\/+/, "");
        } else if (presetDirAbs.startsWith(dataRoot + "/")) {
          startPath = presetDirAbs.slice(dataRoot.length + 1);
        }
      }
      void navigate(startPath, true).then(() => {
        if (!presetDirAbs) return;
        // Выбрать сам каталог как источник для create (не содержимое).
        selected.clear();
        selected.add(startPath);
        updateSelectionInfo();
      });
    } else {
      listBox.append(el("div", { className: "creator-empty" }, ["Нет доступных движков"]));
    }
  })();
}

function openCreatorQueueDialog(onSeeded: () => void): void {
  const overlay = el("div", { className: "modal-overlay" });
  const dialog = el("div", {
    className: "modal-dialog modal-dialog--wide",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "creator-queue-title",
  });

  const listBox = el("div", { className: "creator-queue" });

  let timer: number | null = null;
  let closed = false;

  let dismiss: () => Promise<void> = async () => {
    overlay.remove();
  };
  const finish = () => {
    closed = true;
    if (timer !== null) clearTimeout(timer);
    document.removeEventListener("keydown", onKey);
    void dismiss();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") finish();
  };
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) finish();
  });
  document.addEventListener("keydown", onKey);

  const statusLabel = (t: CreatorTaskOut): string => {
    if (t.status === "completed") return "✓ Готово";
    if (t.status === "failed") return `✗ ${t.message}`;
    if (t.status === "cancelled") return "Отменено";
    return creatorProgressLabel(t.message, t.progress);
  };

  const seedTask = async (t: CreatorTaskOut) => {
    try {
      await fetchJson<TorrentOut>(`/creator/tasks/${t.engine_id}/${t.id}/seed`, {
        method: "POST",
        body: JSON.stringify({ label: "", display_name: "" }),
      });
      showToast("Поставлено на раздачу");
      onSeeded();
      void load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  const cancelTask = async (t: CreatorTaskOut) => {
    try {
      await fetchJson(`/creator/tasks/${t.engine_id}/${t.id}/cancel`, { method: "POST" });
      void load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  const deleteTask = async (t: CreatorTaskOut) => {
    const active = t.status === "queued" || t.status === "processing";
    const question = active
      ? `Прервать и удалить задачу «${t.name || t.source_path}»?`
      : `Удалить задачу «${t.name || t.source_path}» из очереди?`;
    if (!window.confirm(question)) return;
    try {
      await fetchJson(`/creator/tasks/${t.engine_id}/${t.id}`, { method: "DELETE" });
      void load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  const render = (tasks: CreatorTaskOut[]) => {
    listBox.replaceChildren();
    if (tasks.length === 0) {
      listBox.append(el("div", { className: "creator-empty" }, ["Очередь пуста"]));
      return;
    }
    for (const t of tasks) {
      const row = el("div", { className: `creator-task creator-task--${t.status}` });
      const infoKids: Array<string | HTMLElement> = [
        el("span", { className: "creator-task__name" }, [`${t.engine_id}: ${t.name || t.source_path}`]),
        el("span", { className: "creator-task__status" }, [statusLabel(t)]),
      ];
      if (t.upload_hold && (t.status === "queued" || t.status === "processing")) {
        infoKids.push(
          el("span", { className: "creator-task__hold" }, [
            "отдача ограничена на время хеша (HDD), снимем после создания",
          ]),
        );
      }
      const info = el("div", { className: "creator-task__info" }, infoKids);
      const actions = el("div", { className: "creator-task__actions" });
      if (t.status === "queued" || t.status === "processing") {
        const c = el("button", { type: "button", className: "btn btn--sm creator-task__btn" }, [icon("x"), "Отмена"]);
        c.addEventListener("click", () => void cancelTask(t));
        actions.append(c);
      }
      if (t.status === "completed" && t.has_torrent) {
        const dl = el("button", { type: "button", className: "btn btn--sm creator-task__btn" }, [
          icon("download"),
          "Скачать",
        ]);
        dl.addEventListener("click", () =>
          downloadCreatedTorrent(t).catch((e) => showToast(e instanceof Error ? e.message : String(e), true)),
        );
        actions.append(dl);
        const seed = el("button", { type: "button", className: "btn btn--sm btn--primary creator-task__btn" }, [
          icon("play"),
          "Раздать",
        ]);
        seed.addEventListener("click", () => void seedTask(t));
        actions.append(seed);
      }
      const del = el("button", { type: "button", className: "btn btn--sm btn--danger creator-task__btn" }, [
        icon("trash"),
        "Удалить",
      ]);
      del.addEventListener("click", () => void deleteTask(t));
      actions.append(del);
      row.append(info, actions);
      listBox.append(row);
    }
  };

  const load = async () => {
    if (closed) return;
    try {
      const tasks = await fetchJson<CreatorTaskOut[]>("/creator/tasks");
      if (closed) return;
      render(tasks);
      const active = tasks.some((t) => t.status === "queued" || t.status === "processing");
      if (timer !== null) clearTimeout(timer);
      if (active) timer = window.setTimeout(() => void load(), CREATE_POLL_MS);
    } catch (e) {
      if (closed) return;
      listBox.replaceChildren(
        el("div", { className: "creator-empty" }, [e instanceof Error ? e.message : String(e)]),
      );
    }
  };

  dialog.append(
    modalHead("Очередь создания торрентов", "creator-queue-title", finish, refreshIconBtn(() => void load())),
    el("p", { className: "field__hint" }, [
      "Задачи создания на всех движках. Хранятся в памяти движка, автоудаляются через 24 часа " +
        "и очищаются при его перезапуске.",
    ]),
    listBox,
  );
  overlay.append(dialog);
  dismiss = presentModal(overlay);

  listBox.append(el("div", { className: "creator-empty" }, ["Загрузка…"]));
  void load();
}

function showLoginDialog(): void {
  document.querySelector(".login-overlay")?.remove();
  const canDismiss = Boolean(currentRole);
  const overlay = el("div", { className: "login-overlay" });

  const userInput = el("input", {
    type: "text",
    placeholder: "имя пользователя",
    className: "login-input",
    autocomplete: "username",
  }) as HTMLInputElement;
  const passInput = el("input", {
    type: "password",
    placeholder: "пароль",
    className: "login-input",
    autocomplete: "current-password",
  }) as HTMLInputElement;

  const keyInput = el("input", {
    type: "password",
    placeholder: "sk_…",
    className: "login-input login-input--mono",
    value: getApiKey(),
  }) as HTMLInputElement;
  const keyWrap = el("div", { className: "login-keywrap", hidden: "" }, [field("API-ключ", keyInput)]);
  const credsWrap = el("div", { className: "login-creds" }, [
    field("Пользователь", userInput),
    field("Пароль", passInput),
  ]);
  const subText = el("p", { className: "login-sub" }, ["Войдите по имени пользователя и паролю."]);
  const toggleKey = el("button", { type: "button", className: "btn btn--ghost login-alt" }, [
    "Войти по API-ключу",
  ]);
  toggleKey.addEventListener("click", () => {
    const show = keyWrap.hasAttribute("hidden");
    keyWrap.toggleAttribute("hidden", !show);
    credsWrap.toggleAttribute("hidden", show);
    toggleKey.textContent = show ? "Войти по логину и паролю" : "Войти по API-ключу";
    subText.textContent = show ? "Войдите по API-ключу." : "Войдите по имени пользователя и паролю.";
    staggerIn((show ? keyWrap : credsWrap).children, 0.04);
    if (show) keyInput.focus();
    else userInput.focus();
  });

  const errLine = el("p", { className: "login-error", hidden: "" });
  const remember = switchControl("Запомнить вход", rememberLogin(), (on) => setRememberLogin(on));
  const submit = el("button", { type: "button", className: "btn btn--primary login-submit" }, ["Войти"]);

  const win = el("div", {
    className: "login-window",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "login-title",
  });

  const onEsc = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && canDismiss) void dismiss();
  };

  const dismiss = async () => {
    document.removeEventListener("keydown", onEsc);
    await playPop(win, false).finished.catch(() => undefined);
    overlay.remove();
  };

  const finish = async () => {
    await loadMe();
    if (currentRole) {
      await dismiss();
      render();
      return true;
    }
    return false;
  };

  const doLogin = async () => {
    submit.disabled = true;
    errLine.hidden = true;
    try {
      const keyVisible = !keyWrap.hasAttribute("hidden");
      const u = userInput.value.trim();
      const p = passInput.value;
      setRememberLogin(remember.get());
      if (keyVisible && keyInput.value.trim() && !u) {
        setApiKey(keyInput.value.trim());
        try {
          await fetchJson("/auth/key-login", { method: "POST" });
        } catch {
          /* невалидный ключ — обработается ниже через finish() */
        }
        if (await finish()) return;
        throw new Error("Неверный ключ или нет доступа");
      }
      if (!u || !p) throw new Error("Введите логин и пароль");
      await loginWithPassword(u, p);
      if (await finish()) return;
      throw new Error("Не удалось войти");
    } catch (e) {
      errLine.textContent = e instanceof Error ? e.message : String(e);
      errLine.hidden = false;
      submit.disabled = false;
    }
  };
  submit.addEventListener("click", () => void doLogin());
  for (const inp of [userInput, passInput, keyInput]) {
    bindLoginInputFeel(inp);
    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void doLogin();
    });
  }

  const titleRow = el("div", { className: "login-head__row" }, [
    el("h2", { id: "login-title", className: "modal-title" }, ["Вход"]),
  ]);
  if (canDismiss) titleRow.append(modalCloseBtn(() => void dismiss()));

  const stage = el("aside", { className: "login-stage" }, [
    loginStreams(),
    brandLockup(),
    el("div", { className: "login-stage__copy" }, [
      el("p", { className: "login-stage__lead" }, ["Кабинет раздач"]),
      el("p", { className: "login-stage__text" }, [
        "Список, переносы и очереди — с одного входа.",
      ]),
    ]),
    el("p", { className: "login-stage__foot" }, [`v${WEB_VERSION}`]),
  ]);
  const panel = el("div", { className: "login-panel" }, [
    el("div", { className: "login-glow", "aria-hidden": "true" }),
    el("div", { className: "login-brand-mobile" }, [brandLockup()]),
    el("div", { className: "login-panel__inner" }, [
      el("div", { className: "login-head" }, [titleRow, subText]),
      el("div", { className: "login-form" }, [credsWrap, keyWrap, remember.el, errLine, submit]),
      el("div", { className: "login-divider" }, ["или"]),
      toggleKey,
    ]),
  ]);
  win.append(stage, panel);
  overlay.append(win);
  if (canDismiss) {
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) void dismiss();
    });
  }
  document.body.append(overlay);
  document.addEventListener("keydown", onEsc);
  playPop(win, true);
  remember.set(remember.get(), false);
  staggerIn(stage.querySelectorAll(".brand, .login-stage__copy, .login-stage__foot"), 0.07);
  staggerIn(panel.querySelectorAll(".login-head, .login-form, .login-divider, .login-alt"), 0.05);
  userInput.focus();
}

type AccessItem = {
  id: number;
  role: Role;
  enabled: boolean;
  created_at: string | null;
} & ({
  username: string;
  avatar?: string;
  protected?: boolean;
  last_login_at: string | null;
} | {
  name: string;
  prefix: string;
  last_used_at: string | null;
});

function mountAccessInspector(tools: HTMLElement): HTMLElement {
  type Kind = "users" | "keys";
  const records: Record<Kind, AccessItem[]> = { users: [], keys: [] };
  const selected: Record<Kind, number | undefined> = { users: undefined, keys: undefined };
  const errors: Partial<Record<Kind, string>> = {};
  let active: Kind = "users";
  let creating = false;
  let busy = false;
  const button = (label: string, run: () => void, style = "") => {
    const btn = el("button", { type: "button", className: "btn btn--sm " + style }, [label]) as HTMLButtonElement;
    btn.addEventListener("click", run);
    return btn;
  };
  const tabs = el("div", { className: "access-tabs" });
  const list = el("div", { className: "access-list" });
  const detail = el("section", { className: "panel access-detail" });
  tools.append(
    button("+ Пользователь", () => choose("users", true), "btn--primary"),
    button("+ Ключ API", () => choose("keys", true)),
  );
  const panel = el("div", { className: "access-inspector" }, [
    el("aside", { className: "panel access-directory" }, [tabs, list]), detail,
  ]);
  function choose(kind: Kind, add = false) {
    if (busy) return;
    active = kind;
    creating = add;
    paint();
    if (add) detail.querySelector("input")?.focus();
    if (add && window.innerWidth <= 800) detail.scrollIntoView({ block: "nearest" });
  }
  const identity = (item: AccessItem) => {
    const user = "username" in item;
    const mark = user ? avatarNode(item.avatar ?? "", item.username, 36) : icon("key");
    return el("span", { className: "access-identity" }, [
      mark, el("span", {}, [
        el("strong", {}, [user ? item.username : item.name || "(без названия)"]),
        ...(user && item.protected ? [el("span", { className: "key-row__tag" }, ["основной"])] : []),
        el("small", {}, [(user ? roleName(item.role) : item.prefix + "…") + (item.enabled ? "" : " · выключен")]),
      ]),
    ]);
  };
  async function load(kind: Kind) {
    try {
      records[kind] = await fetchJson<AccessItem[]>("/auth/" + kind);
      delete errors[kind];
    } catch (e) {
      errors[kind] = e instanceof Error ? e.message : String(e);
    }
  }
  async function write(run: () => Promise<void>) {
    if (busy) return;
    busy = true;
    panel.inert = tools.inert = true;
    try {
      await run();
      creating = false;
      await load(active);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      busy = false;
      panel.inert = tools.inert = false;
      if (!creating) paint();
    }
  }
  function createForm() {
    const user = active === "users";
    const form = el("form", { className: "access-form" });
    const name = el("input", { type: "text", autocomplete: "off" }) as HTMLInputElement;
    const pass = el("input", { type: "password", autocomplete: "new-password" }) as HTMLInputElement;
    const role = el("select", { className: "select" }) as HTMLSelectElement;
    fillRoleSelect(role, user ? "operator" : "viewer");
    const field = (title: string, input: HTMLElement) => el("label", {}, [title, input]);
    form.append(field(user ? "Имя пользователя" : "Название ключа", name));
    if (user) form.append(field("Пароль (минимум 6 символов)", pass));
    else form.append(el("small", {}, ["Ключ показывается один раз при создании — сохраните его."]));
    form.append(field("Роль", role), el("div", { className: "access-actions" }, [
      el("button", { type: "submit", className: "btn btn--sm btn--primary" }, [user ? "Добавить" : "Создать ключ"]),
      button("Отмена", () => choose(active)),
    ]));
    form.addEventListener("submit", ev => {
      ev.preventDefault();
      const value = name.value.trim();
      if (user && (!value || pass.value.length < 6)) {
        showToast("Имя и пароль (мин. 6) обязательны", true);
        return;
      }
      void write(async () => {
        if (user) {
          const item = await fetchJson<AccessItem>("/auth/users", {
            method: "POST", body: JSON.stringify({ username: value, password: pass.value, role: role.value }),
          });
          selected.users = item.id;
          pass.value = "";
          showToast("Пользователь добавлен");
        } else {
          const res = await fetchJson<{ key: string; item: AccessItem }>("/auth/keys", {
            method: "POST", body: JSON.stringify({ name: value, role: role.value }),
          });
          selected.keys = res.item.id;
          showNewKeyDialog(res.key);
        }
      });
    });
    detail.append(el("h2", {}, [user ? "Добавить пользователя" : "Создать ключ API"]), form);
  }
  function inspect(item: AccessItem) {
    const user = "username" in item;
    const protectedUser = user && item.protected;
    const path = "/auth/" + active + "/" + item.id;
    const patch = (data: object) => write(async () => {
      await fetchJson(path, { method: "PATCH", body: JSON.stringify(data) });
    });
    const row = (title: string, value: string | HTMLElement) =>
      el("div", { className: "access-fact" }, [el("span", {}, [title]), value]);
    const when = (date: string | null) => date ? new Date(date).toLocaleString("ru-RU") : "—";
    const actions = el("div", { className: "access-actions" });
    let role: string | HTMLElement = roleName(item.role);
    if (user) {
      if (!protectedUser) {
        const select = el("select", { className: "select select--sm", "aria-label": "Роль" }) as HTMLSelectElement;
        for (const r of ROLE_VALUES) select.append(el("option", { value: r }, [roleName(r)]));
        select.value = item.role;
        select.addEventListener("change", () => void patch({ role: select.value }));
        role = select;
      }
      actions.append(button("Сменить пароль", () => openPasswordDialog({
        kind: "reset", userId: item.id, username: item.username,
      })));
    }
    detail.append(el("h2", {}, ["Параметры доступа"]), identity(item),
      row("Состояние", el("strong", { className: item.enabled ? "access-on" : "access-off" },
        [item.enabled ? "Включён" : "Выключен"])),
      row("Создан", when(item.created_at)),
      row(user ? "Последний вход" : "Последнее использование", when(user ? item.last_login_at : item.last_used_at)),
      row("Роль", role),
      row("Доступ", item.enabled ? ROLE_LABEL[item.role].split("(")[1]?.replace(")", "") || roleName(item.role) : "Закрыт"),
    );
    if (protectedUser) {
      detail.append(el("p", { className: "field__hint" }, ["Основная учётная запись защищена от смены роли, отключения и удаления."]));
    } else {
      actions.append(button(item.enabled ? "Выключить" : "Включить", () => void patch({ enabled: !item.enabled })),
        button("Удалить", () => {
          const target = user ? "пользователя «" + item.username : "ключ «" + (item.name || item.prefix);
          if (window.confirm("Удалить " + target + "»?")) void write(async () => { await fetchDelete(path); });
        }, "btn--danger"));
    }
    detail.append(actions);
  }
  function paint() {
    tabs.replaceChildren();
    for (const k of ["users", "keys"] as const) {
      const title = k === "users" ? "Учётные записи" : "Ключи API";
      const tab = button(title + (errors[k] ? "" : " · " + records[k].length), () => choose(k));
      tab.setAttribute("aria-pressed", String(active === k));
      tabs.append(tab);
    }
    list.replaceChildren();
    detail.replaceChildren();
    if (errors[active]) {
      list.append(el("p", { className: "field__hint" }, [errors[active]!]),
        button("Повторить", async () => {
          panel.inert = tools.inert = true;
          await load(active);
          panel.inert = tools.inert = false;
          paint();
        }));
      return;
    }
    const items = records[active];
    const current = items.find(x => x.id === selected[active]) ?? items[0];
    selected[active] = current?.id;
    for (const item of items) {
      const pick = el("button", {
        type: "button", className: "access-pick", "aria-pressed": String(!creating && item === current),
      }, [identity(item), icon("chevron-right")]);
      pick.addEventListener("click", () => {
        selected[active] = item.id;
        choose(active);
        if (window.innerWidth <= 800) detail.scrollIntoView({ block: "nearest" });
      });
      list.append(pick);
    }
    const picked = list.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (picked) {
      const offset = picked.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (offset < 0 || offset + picked.offsetHeight > list.clientHeight) list.scrollTop += offset;
    }
    if (creating) createForm();
    else if (current) inspect(current);
    else detail.append(el("p", {}, [active === "users" ? "Пользователей пока нет" : "Ключей пока нет"]),
      button(active === "users" ? "Добавить пользователя" : "Создать ключ", () => choose(active, true)));
  }
  list.textContent = "Загрузка…";
  panel.inert = tools.inert = true;
  void Promise.all([load("users"), load("keys")]).then(() => {
    panel.inert = tools.inert = false;
    paint();
  });
  return panel;
}

type BackupItem = { filename: string; size: number; created_at: string };
type EngineMetaItem = { engine_id: string; latest_at: string; age_hours: number; stale: boolean };
type EngineMetaOut = {
  available: boolean;
  size?: number;
  engines: EngineMetaItem[];
  latest_at: string | null;
  age_hours?: number;
  stale: boolean;
};
type BackupsOut = {
  dir: string;
  available: boolean;
  items: BackupItem[];
  latest_at?: string | null;
  age_hours?: number | null;
  stale: boolean;
  stale_after_hours?: number;
  engine_meta?: EngineMetaOut;
};

type JobEnqueueOut = { enqueued: boolean; job: string; job_id?: string | null };
type JobResultOut = { job_id: string; status: string; success?: boolean; result?: unknown };

function pollJobResult(jobId: string, timeoutMs = 30000): Promise<JobResultOut | null> {
  // WS (Фаза 7, WS-4): результат джобы пушем через канал job:{id} (бэкенд — ws_pollers следит за
  // arq). Поллинг остаётся фолбэком, если WS-канал молчит. Кто первый отдаст терминальный статус.
  const deadline = Date.now() + timeoutMs;
  return new Promise<JobResultOut | null>((resolve) => {
    let done = false;
    let off: (() => void) | null = null;
    let timer = 0;
    const finish = (r: JobResultOut | null) => {
      if (done) return;
      done = true;
      off?.();
      if (timer) window.clearTimeout(timer);
      resolve(r);
    };
    const consider = (r: JobResultOut | undefined) => {
      if (r && (r.status === "complete" || r.status === "not_found")) finish(r);
    };
    off = wsSubscribe(`job:${jobId}`, (msg) => consider(msg.data as JobResultOut));
    const poll = async () => {
      if (done) return;
      if (Date.now() >= deadline) return finish(null);
      try {
        const r = await fetchJson<JobResultOut>(`/jobs/result/${encodeURIComponent(jobId)}`);
        if (r.status === "complete" || r.status === "not_found") return finish(r);
      } catch {
        // транзиентная ошибка — повторим
      }
      timer = window.setTimeout(() => void poll(), 1500);
    };
    void poll();
  });
}

function formatJobResult(job: string, res: JobResultOut): string {
  if (res.status === "not_found") return "результат недоступен (устарел)";
  if (res.success === false) {
    return `ошибка: ${typeof res.result === "string" ? res.result : JSON.stringify(res.result)}`;
  }
  const r = res.result as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object") return "готово";
  if (job === "check_engine_health") {
    const ids = Object.keys((r.engines ?? {}) as Record<string, unknown>);
    return ids.length ? `движки отвечают: ${ids.length} (${ids.join(", ")})` : "движки не ответили";
  }
  if (job === "sync_runtime_to_db") {
    return (
      `runtime ${r.runtime_total ?? "?"} · в БД ${r.db_total ?? "?"} · ` +
      `обновлено статусов ${r.updated_status ?? 0}, infohash ${r.updated_info_hash ?? 0}; ` +
      `в runtime без БД ${r.runtime_missing_db ?? 0}, в БД без runtime ${r.db_missing_runtime ?? 0}`
    );
  }
  if (job === "restore_engine" || job === "bulk_register_engine") {
    const parts: string[] = [];
    if ("restored" in r) parts.push(`восстановлено ${r.restored}`);
    if ("registered" in r) parts.push(`зарегистрировано ${r.registered}`);
    if ("failed" in r) parts.push(`ошибок ${r.failed}`);
    return parts.join(" · ") || "готово";
  }
  if (job === "restore_all_engines") {
    const engines = (r.engines ?? []) as Array<Record<string, unknown>>;
    const restored = engines.reduce((s, e) => s + (Number(e.restored) || 0), 0);
    const failed = engines.reduce((s, e) => s + (Number(e.failed) || 0), 0);
    return `движков ${engines.length} · восстановлено ${restored} · ошибок ${failed}`;
  }
  return "готово";
}

function settingsDialog(title: string, content: HTMLElement) {
  const close = el("button", { type: "button", className: "ops-close", title: "Закрыть" }, ["×"]);
  close.setAttribute("aria-label", "Закрыть");
  const dialog = document.createElement("dialog");
  dialog.className = "ops-dialog";
  dialog.setAttribute("aria-label", title);
  dialog.append(el("div", { className: "ops-sheet" }, [
    el("div", { className: "ops-head" }, [el("strong", {}, [title]), close]),
    content,
  ]));
  close.onclick = () => dialog.close();
  let startedOutside = false;
  dialog.onpointerdown = event => { startedOutside = event.target === dialog; };
  dialog.onclick = event => {
    if (startedOutside && event.target === dialog) dialog.close();
  };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

function confirmMaintenance(action: string, message: string): Promise<boolean> {
  const cancel = el("button", { type: "button", className: "btn" }, ["Отмена"]);
  const accept = el("button", { type: "button", className: "btn btn--danger" }, [action]);
  const dialog = settingsDialog("Подтверждение действия", el("div", { className: "ops-confirm" }, [
    el("p", {}, [message]), el("div", { className: "btn-row" }, [cancel, accept]),
  ]));
  cancel.onclick = () => dialog.close();
  accept.onclick = () => dialog.close("accepted");
  cancel.focus();
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "accepted"), { once: true });
  });
}

function settingsFact(label: string, value: string, state = "") {
  return el("div", { className: "ops-fact" }, [
    el("span", {}, [label]), el("strong", { className: state }, [value]),
  ]);
}

function mountOperations() {
  const summary = el("span", { className: "field__hint" });
  const side = el("div", { className: "ops-side" });
  const jobs = mountMaintenancePanel(() => {
    const choices = el("div", { className: "ops-services" });
    for (const service of side.querySelectorAll<HTMLButtonElement>(".ops-services button")) {
      const choice = el("button", { type: "button", className: "btn" }, [service.textContent ?? ""]);
      choice.onclick = () => {
        choices.closest("dialog")?.close();
        service.click();
      };
      choices.append(choice);
    }
    if (!choices.childElementCount) choices.textContent = "Перезапуск недоступен";
    settingsDialog("Выберите компонент", choices);
  });
  const panel = el("section", { className: "panel ops" }, [
    el("div", { className: "ops-head" }, [el("strong", {}, ["Центр управления"]), summary]),
    el("div", { className: "ops-grid" }, [jobs, side]),
  ]);
  function updateSummary() {
    summary.textContent = [".ops-services", ".ops-engines"].map((sel, i) => {
      const buttons = side.querySelectorAll(sel + " button");
      return buttons.length ? (i ? "Движки без ошибок " : "Компоненты ") +
        side.querySelectorAll(sel + " .is-up").length + "/" + buttons.length : "";
    }).filter(Boolean).join(" · ");
  }
  side.append(mountEngineRegistryPanel(updateSummary), mountComponentsPanel(updateSummary));
  updateSummary();
  return panel;
}

function mountComponentsPanel(updated: () => void): HTMLElement {
  const head = el("div", { className: "ops-head ops-label" }, ["Компоненты"]);
  const list = el("div", { className: "ops-services" });
  const panel = el("section", {}, [head, list]);

  const LABELS: Record<string, string> = {
    api: "API",
    db: "PostgreSQL",
    redis: "Redis",
    queue_worker: "Очередь (ARQ)",
  };
  const CONFIRMS: Record<string, string> = {
    api: "Перезапустить API? Веб-интерфейс на пару секунд потеряет связь.",
    db: "Перезапустить PostgreSQL? На время рестарта изменения в БД будут недоступны.",
    redis: "Перезапустить Redis? Очередь задач кратко прервётся.",
    queue_worker: "Перезапустить воркер очереди (ARQ)?",
  };
  const ORDER = ["api", "db", "redis", "queue_worker"];

  const restart = async (service: string, btn: HTMLButtonElement) => {
    if (!await confirmMaintenance("Перезапустить", CONFIRMS[service] ?? `Перезапустить «${service}»?`)) return;
    btn.disabled = true;
    try {
      const r = await fetchJson<{ message?: string }>(
        `/components/${encodeURIComponent(service)}/restart`,
        { method: "POST" },
      );
      showToast(r.message ?? `${LABELS[service] ?? service}: перезапущен`);
      setTimeout(() => void reload(), 2000);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      btn.disabled = false;
    }
  };

  const reload = async () => {
    try {
      const data = await fetchJson<ComponentsOut>("/components");
      list.replaceChildren();
      if (!data.available) {
        list.append(el("p", { className: "field__hint" }, [data.reason ?? "Перезапуск недоступен"]));
        return;
      }
      const byService = new Map((data.components ?? []).map((c) => [c.service, c]));
      for (const svc of ORDER) {
        const c = byService.get(svc);
        const running = c?.state === "running";
        const row = el("div", { className: "ops-content" });
        const meta = settingsFact("Состояние", c?.status ?? "Контейнер не найден", running ? "good" : "bad");
        const btn = el("button", { type: "button", className: "btn btn--sm btn--danger" }, [
          "Перезапустить",
        ]) as HTMLButtonElement;
        if (!c) btn.disabled = true;
        btn.addEventListener("click", () => void restart(svc, btn));
        row.append(meta, el("div", { className: "btn-row" }, [btn]));
        const tile = el("button", { type: "button", className: running ? "is-up" : "is-down",
          title: c?.status ?? "Контейнер не найден" }, [LABELS[svc]]);
        tile.onclick = () => settingsDialog("Компонент · " + LABELS[svc], row);
        list.append(tile);
      }
    } catch (e) {
      list.replaceChildren(
        el("p", { className: "field__hint" }, [e instanceof Error ? e.message : String(e)]),
      );
    } finally {
      updated();
    }
  };

  head.append(refreshIconBtn(() => void reload()));
  void reload();
  return panel;
}

function mountMaintenancePanel(pickService: () => void): HTMLElement {
  const panel = el("section", { className: "ops-jobs" }, [
    el("div", { className: "ops-label" }, ["Что нужно сделать?"]),
  ]);
  const out = el("div", { className: "field__hint job-result" }, [""]);

  const run = async (path: string, label: string, btn: HTMLButtonElement) => {
    btn.disabled = true;
    out.className = "field__hint job-result";
    out.textContent = `${label}: выполняется…`;
    try {
      const enq = await fetchJson<JobEnqueueOut>(path, { method: "POST" });
      if (!enq.job_id) {
        out.textContent = `${label}: задача поставлена в очередь`;
        return;
      }
      const res = await pollJobResult(enq.job_id);
      if (!res) {
        out.textContent = `${label}: выполняется в фоне (результат не дождались)`;
        return;
      }
      out.textContent = `${label}: ${formatJobResult(enq.job, res)}`;
      out.className =
        res.success === false || res.status === "not_found"
          ? "field__hint job-result conn-bad"
          : "field__hint job-result conn-ok";
    } catch (e) {
      out.textContent = "";
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      btn.disabled = false;
    }
  };

  const restoreAll = el("button", { type: "button", className: "btn btn--sm btn--primary" }, [
    "Восстановить все движки",
  ]);
  restoreAll.addEventListener("click", async () => {
    if (!await confirmMaintenance("Восстановить все", "Запустить восстановление всех раздач из БД на всех движках?")) return;
    void run("/jobs/restore-all", "Восстановление всех движков", restoreAll);
  });

  const syncRuntime = el("button", { type: "button", className: "btn btn--sm" }, [
    "Сверить раздачи с БД",
  ]);
  syncRuntime.addEventListener("click", () => void run("/jobs/sync-runtime", "Сверка runtime", syncRuntime));

  const healthCheck = el("button", { type: "button", className: "btn btn--sm" }, [
    "Проверить движки",
  ]);
  healthCheck.addEventListener("click", () =>
    void run("/jobs/engine-health-check", "Проверка движков", healthCheck),
  );

  const restart = el("button", { type: "button" }, ["Перезапустить компонент"]);
  restart.onclick = pickService;
  for (const [button, symbol, hint] of [
    [healthCheck, "⌁", "Проверить доступность всех движков"],
    [syncRuntime, "⇄", "Сопоставить состояние движков с записями в базе"],
    [restart, "↻", "Выбрать сервис для перезапуска"],
    [restoreAll, "↶", "Заново загрузить раздачи из БД на все движки"],
  ] as const) {
    button.className = "ops-job";
    button.replaceChildren(el("span", {}, [symbol]), el("span", {}, [
      el("strong", {}, [button.textContent ?? ""]), el("small", {}, [hint]),
    ]));
    panel.append(button);
  }
  panel.append(out);
  return panel;
}

function fmtUptime(s: number | null | undefined): string {
  if (s == null || s < 0) return "—";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}д ${h}ч`;
  if (h > 0) return `${h}ч ${m}м`;
  if (m > 0) return `${m}м`;
  return `${s}с`;
}

function buildEngineDetail(info: EngineInfoOut): HTMLElement {
  const wrap = el("div", { className: "engine-detail__grid" });
  const reg = info.registry;
  const sys = info.sysinfo;
  const conn = info.connectivity;
  const ses = info.session;

  const kv = (label: string, value: string | null | undefined, cls?: string) =>
    el("div", { className: "engine-detail__kv" }, [
      el("span", { className: "engine-detail__k" }, [label]),
      el("span", { className: `engine-detail__v${cls ? ` ${cls}` : ""}` }, [value && value !== "" ? value : "—"]),
    ]);

  const section = (title: string, rows: HTMLElement[]) =>
    el("div", { className: "engine-detail__sec" }, [
      el("div", { className: "engine-detail__title" }, [title]),
      ...rows,
    ]);

  const memUsed =
    sys && sys.mem_total != null && sys.mem_available != null ? sys.mem_total - sys.mem_available : null;
  const diskUsed =
    sys && sys.disk_total != null && sys.disk_free != null ? sys.disk_total - sys.disk_free : null;
  const load =
    sys && sys.load1 != null ? `${sys.load1} / ${sys.load5 ?? "—"} / ${sys.load15 ?? "—"}` : null;

  wrap.append(
    section("Расположение", [
      kv("URL оркестратора", reg.url),
      kv("LAN/адрес", reg.advertise_host),
      kv("Контейнер/хост", sys?.hostname),
      kv("ОС", sys?.os),
      kv("libtorrent", sys?.libtorrent ?? sys?.backend ?? null),
      kv(
        "Версия движка",
        sys?.version ? `v${sys.version}${sys.built_at ? ` · ${fmtBuildTime(sys.built_at)}` : ""}` : null,
      ),
      kv("Аптайм", fmtUptime(sys?.uptime_seconds)),
      kv("Источник", `${reg.source}${reg.in_pool ? " · в пуле" : ""}${reg.stale ? " · протух" : ""}`),
    ]),
    section("Сеть", [
      kv("Локальный IP", sys?.local_ip),
      kv("Внешний (WAN) IP", sys?.wan_ip, "engine-detail__v--mono"),
      kv("TLS", reg.tls ? "да" : "нет"),
      kv(
        "API",
        conn?.reachable ? `доступен · ${conn.api_latency_ms ?? "?"} мс` : `недоступен${conn?.error ? ` (${conn.error})` : ""}`,
        conn?.reachable ? "conn-ok" : "conn-bad",
      ),
      kv(
        "BT-порт",
        conn
          ? `${conn.bt_port ?? "?"} · ${conn.bt_listening ? "слушает" : "не слушает"}${conn.bt_reachable_hint ? " · входящие ✓" : ""}`
          : null,
      ),
      kv("DHT-узлы", conn?.bt?.dht_nodes != null ? String(conn.bt.dht_nodes) : null),
      kv("Слушает интерфейсы", sys?.listen_interfaces),
    ]),
    section("Нагрузка", [
      kv("CPU", sys?.cpu_pct != null ? `${sys.cpu_pct}% · ${sys.cpu_count ?? "?"} ядер` : null),
      kv("Load avg (1/5/15)", load),
      kv("RAM хоста", memUsed != null ? `${fmtBytes(memUsed)} / ${fmtBytes(sys?.mem_total)}` : null),
      kv("RSS процесса", fmtBytes(sys?.proc_rss)),
      kv(
        "Диск раздачи",
        diskUsed != null ? `${fmtBytes(diskUsed)} / ${fmtBytes(sys?.disk_total)} · своб. ${fmtBytes(sys?.disk_free)}` : null,
      ),
      kv("Путь раздачи", sys?.storage_path ?? reg.storage_prefix ?? sys?.data_root),
    ]),
    section("Раздачи", [
      kv("Всего", ses?.torrents != null ? String(ses.torrents) : null),
      kv("Активных", ses?.torrents_active != null ? String(ses.torrents_active) : null),
      kv("Отдача / приём", ses ? `${fmtRate(ses.upload_rate)} / ${fmtRate(ses.download_rate)}` : null),
      kv("Роздано всего", fmtBytes(ses?.total_uploaded)),
      kv("Скачано всего", fmtBytes(ses?.total_downloaded)),
      kv("Пиры / сиды", ses ? `${fmtSeeds(ses.leechers)} / ${fmtSeeds(ses.seeds)}` : null),
    ]),
  );
  return wrap;
}

function focusHealthCard(key: string): void {
  const cards = document.querySelectorAll<HTMLElement>(".info-pane .health-card");
  Array.from(cards).find(card => card.dataset.component === key)?.focus({ preventScroll: true });
}

function showEngineDetailModal(engineId: string, engineName: string, component?: HealthComponent): void {
  const overlay = el("div", { className: "modal-overlay" });
  const dialog = el("div", {
    className: "modal-dialog modal-dialog--wide",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "engine-dialog-title",
  });
  const loading = el("p", { className: "field__hint" }, ["Загрузка…"]);
  const bodyEl = el("div", { className: "engine-modal__body" }, [loading]);

  dialog.classList.add("overview-dialog");
  function showSummary(component: HealthComponent) {
    const summary = el("div", { className: "overview-dialog__summary" });
    const fact = (label: string, value: string) => el("div", {}, [
      el("small", {}, [label]), el("strong", {}, [value]),
    ]);
    summary.append(
      fact("Состояние", HEALTH_STATUS_LABEL[component.status]),
      fact("Отклик", component.latency_ms != null ? component.latency_ms + " мс" : "—"),
    );
    if (component.tls) summary.append(fact("Соединение", "TLS"));
    if (component.version) summary.append(fact("Версия", "v" + component.version));
    if (component.built_at) summary.append(fact("Сборка", fmtBuildTime(component.built_at)));
    const details = el("div", { className: "overview-dialog__intro" }, [summary]);
    if (component.detail) details.append(el("p", {}, [component.detail]));
    bodyEl.prepend(details);
    if (component.kind === "core") dialog.classList.add("overview-dialog--core");
  }
  if (component) showSummary(component);
  else {
    const pending = el("p", { className: "field__hint" }, ["Проверяю состояние движка…"]);
    bodyEl.prepend(pending);
    void fetchJson<HealthFull>("/health/full", { signal: AbortSignal.timeout(10000) })
      .then(data => {
        const engine = data.components.find(c => c.kind === "engine" && (c.engine_id ?? c.id) === engineId);
        if (engine) {
          pending.remove();
          showSummary(engine);
        } else {
          pending.textContent = "Нет данных о состоянии движка";
        }
      })
      .catch(() => { pending.textContent = "Сводка состояния временно недоступна"; });
  }
  const close = () => {
    document.removeEventListener("keydown", onKey);
    void dismiss().then(() => {
      if (component) focusHealthCard(component.kind + ":" + component.id);
    });
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") close();
  };
  dialog.append(modalHead(component?.kind === "core" || /^Движок /i.test(engineName) ? engineName : "Движок " + engineName, "engine-dialog-title", close), bodyEl);
  overlay.append(dialog);
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  document.addEventListener("keydown", onKey);
  const dismiss = presentModal(overlay);
  dialog.querySelector<HTMLButtonElement>(".modal-close")?.focus();

  if (component?.kind === "core") {
    loading.remove();
    return;
  }
  void (async () => {
    try {
      const info = await fetchJson<EngineInfoOut>(`/engines/${encodeURIComponent(engineId)}/info`);
      loading.replaceWith(buildEngineDetail(info));
    } catch (e) {
      loading.replaceWith(
        el("p", { className: "field__hint conn-bad" }, [e instanceof Error ? e.message : String(e)]),
      );
    }
  })();
}

function mountEngineRegistryPanel(updated: () => void): HTMLElement {
  const head = el("div", { className: "ops-head ops-label" }, ["Движки"]);
  const list = el("div", { className: "ops-engines" });
  const panel = el("section", {}, [head, list]);

  const fmtAge = (s: number | null) => {
    if (s == null) return "никогда";
    if (s < 60) return `${s} с назад`;
    if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
    if (s < 86400) return `${Math.floor(s / 3600)} ч назад`;
    return `${Math.floor(s / 86400)} дн назад`;
  };

  const probe = async (id: string, btn: HTMLButtonElement, out: HTMLElement) => {
    btn.disabled = true;
    out.textContent = "проверка…";
    try {
      const r = await fetchJson<ConnectivityOut>(`/engines/${encodeURIComponent(id)}/connectivity`);
      if (!r.reachable) {
        out.textContent = `API недоступен: ${r.error ?? "нет ответа"}`;
        out.className = "key-row__sub conn-bad";
      } else {
        const bt = r.bt_listening ? `BT ${r.bt_port ?? "?"} слушает` : "BT не слушает";
        const inc = r.bt_reachable_hint ? " · входящие ✓" : "";
        out.textContent = `API ✓ ${r.api_latency_ms} мс · ${bt}${inc}`;
        out.className = "key-row__sub conn-ok";
      }
    } catch (e) {
      out.textContent = e instanceof Error ? e.message : String(e);
      out.className = "key-row__sub conn-bad";
    } finally {
      btn.disabled = false;
    }
  };

  const jobBtn = (label: string, path: string, confirmMsg?: string) => {
    const b = el("button", { type: "button", className: "btn btn--sm" }, [label]) as HTMLButtonElement;
    b.addEventListener("click", async () => {
      if (confirmMsg && !await confirmMaintenance("Восстановить", confirmMsg)) return;
      b.disabled = true;
      try {
        const enq = await fetchJson<JobEnqueueOut>(path, { method: "POST" });
        if (!enq.job_id) {
          showToast(`${label}: уже выполняется`);
          return;
        }
        const res = await pollJobResult(enq.job_id);
        if (res) showToast(`${label}: ${formatJobResult(enq.job, res)}`, res.success === false);
        else showToast(`${label}: выполняется в фоне`);
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
      } finally {
        b.disabled = false;
      }
    });
    return b;
  };

  const reload = async () => {
    try {
      const rows = await fetchJson<EngineRegistryItem[]>("/engines/registry");
      list.replaceChildren();
      if (rows.length === 0) {
        list.append(el("p", { className: "field__hint" }, ["Движков нет"]));
        return;
      }
      const groups = new Map<string, HTMLElement>();
      rows.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
      for (const e of rows) {
        const offline = e.stale || !e.in_pool;
        const row = el("div", { className: "ops-content" });
        const tags: string[] = [e.source];
        if (e.in_pool) tags.push("в пуле");
        if (e.stale) tags.push("устаревший отклик");
        if (!e.enabled) tags.push("выключен");
        const meta = el("div", {}, [
          settingsFact("Состояние", !e.enabled ? "Выключен" : e.stale ? "Устаревший отклик" :
            e.in_pool ? "В пуле" : "Вне пула", offline || !e.enabled ? "bad" : "good"),
          settingsFact("Последний отклик", fmtAge(e.age_seconds)),
          settingsFact("Регистрация", e.source === "dynamic" ? "Динамическая" :
            e.source === "static" ? "Статическая" : e.source),
          settingsFact("Соединение", e.url.startsWith("https") ? "HTTPS · TLS" : "HTTP"),
        ]);
        const connOut = el("span", { className: "key-row__sub" }, [""]);
        const probeBtn = el("button", { type: "button", className: "btn btn--sm" }, [
          "Проверить связь",
        ]) as HTMLButtonElement;
        probeBtn.addEventListener("click", () => void probe(e.id, probeBtn, connOut));
        const restoreBtn = jobBtn(
          "Восстановить",
          `/jobs/restore-engine/${encodeURIComponent(e.id)}`,
          `Восстановить раздачи движка «${e.id}» из БД?`,
        );
        const registerBtn = jobBtn(
          "Дорегистрировать",
          `/jobs/bulk-register/${encodeURIComponent(e.id)}`,
        );
        const restartBtn = el("button", { type: "button", className: "btn btn--sm btn--danger" }, [
          "Перезапустить",
        ]) as HTMLButtonElement;
        restartBtn.addEventListener("click", async () => {
          if (!await confirmMaintenance("Перезапустить", `Перезапустить контейнер движка «${e.id}»?`)) return;
          restartBtn.disabled = true;
          try {
            await fetchJson(`/components/${encodeURIComponent(`engine-${e.id}`)}/restart`, {
              method: "POST",
            });
            showToast(`Движок ${e.id}: перезапущен`);
            setTimeout(() => void reload(), 2000);
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), true);
          } finally {
            restartBtn.disabled = false;
          }
        });
        row.append(
          meta,
          el("div", { className: "btn-row" }, [probeBtn, registerBtn, restoreBtn, restartBtn]),
          connOut,
        );
        const prefix = enginePrefix(e.id);
        let group = groups.get(prefix);
        if (!group) {
          group = el("div", { className: "ops-group" }, [el("span", {}, [prefix])]);
          groups.set(prefix, group);
          list.append(group);
        }
        const tile = el("button", { type: "button", title: tags.join(" · "),
          className: offline || !e.enabled ? "is-down" : "is-up" }, [e.id]);
        tile.onclick = () => settingsDialog("Движок " + e.id, row);
        group.append(tile);
      }
    } catch (e) {
      list.replaceChildren(el("p", { className: "field__hint" }, [e instanceof Error ? e.message : String(e)]));
    } finally {
      updated();
    }
  };

  head.append(refreshIconBtn(() => void reload()));
  void reload();
  return panel;
}

function revealBackupDay(tile: HTMLElement) {
  requestAnimationFrame(() => {
    const strip = tile.parentElement;
    if (!strip || !strip.clientWidth) return;
    const bounds = strip.getBoundingClientRect();
    const day = tile.getBoundingClientRect();
    if (day.right > bounds.right) strip.scrollLeft += Math.ceil(day.right - bounds.right);
    if (day.left < bounds.left) strip.scrollLeft -= Math.ceil(bounds.left - day.left);
  });
}

function mountBackupsPanel(): HTMLElement {
  const panel = el("section", { className: "panel" });
  const head = el("div", { className: "panel__head panel__head--with-action" }, ["Резервные копии БД"]);
  const createBtn = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Создать сейчас"]);
  head.append(createBtn);
  panel.append(head);

  const body = el("div", { className: "panel__body" });
  // Возраст последней копии на виду: молча сломавшийся cron однажды уже стоил
  // 23 дней без бэкапов, а по списку файлов это заметно только приглядевшись к датам.
  const status = el("div", { className: "backup-status" });
  const hint = el("p", { className: "field__hint" }, ["Загрузка…"]);
  const list = el("div", { className: "keys-list" });
  body.append(status, hint, list);
  panel.append(body);

  const fmtAge = (hours: number): string => {
    if (hours < 1) return "меньше часа назад";
    if (hours < 24) return `${Math.round(hours)} ч назад`;
    const days = Math.floor(hours / 24);
    return days === 1 ? "вчера" : `${days} дн. назад`;
  };

  const renderStatus = (data: BackupsOut) => {
    status.replaceChildren();
    const rows: HTMLElement[] = [];

    const dbStale = data.stale;
    const dbText =
      data.age_hours == null
        ? "БД: копий ещё нет"
        : `БД: последняя копия ${fmtAge(data.age_hours)}`;
    rows.push(
      el("div", { className: `backup-status__row${dbStale ? " backup-status__row--warn" : ""}` }, [
        el("span", { className: "backup-status__dot" }),
        el("span", {}, [dbText]),
      ]),
    );

    const meta = data.engine_meta;
    if (dbStale || meta?.stale) {
      rows.push(
        el("div", { className: "backup-status__note" }, [
          `Бэкап суточный — если копия старше ${data.stale_after_hours ?? 48} ч, проверьте cron на CT400: ` +
            "bash /opt/containerd/scripts/db-backup.sh",
        ]),
      );
    }
    status.append(...rows);
  };

  const reload = async () => {
    try {
      const data = await fetchJson<BackupsOut>("/backups");
      if (!data.available) {
        status.replaceChildren();
        hint.textContent = `Каталог бэкапов недоступен (${data.dir}). Проверьте монтирование.`;
        list.replaceChildren();
        return;
      }
      renderStatus(data);
      hint.textContent = `Каталог: ${data.dir} · копий: ${data.items.length}`;
      list.replaceChildren();
      const meta = data.engine_meta;
      const archiveText = !meta?.available ? "Нет данных" :
        meta.latest_at == null || meta.age_hours == null ? "Архивов пока нет" :
        `Движков: ${meta.engines.length} · Последний архив ${fmtAge(meta.age_hours)}`;
      const archives = el("div", { className: "backup-archives" }, [
        el("strong", {}, ["Архивы движков"]),
        el("span", { className: meta?.stale ? "backup-status__row--warn" : "" }, [archiveText]),
      ]);
      const card = el("div", { className: "backup-card" }, [archives]);
      if (data.items.length === 0) {
        list.append(el("p", { className: "field__hint" }, ["Пока нет ни одной копии"]), card);
        return;
      }
      const days = new Map<string, BackupItem[]>();
      for (const item of [...data.items].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
        const day = new Date(item.created_at).toLocaleDateString("ru-RU");
        if (!days.has(day)) days.set(day, []);
        days.get(day)!.push(item);
      }
      const timeline = el("div", { className: "ops-timeline" });
      timeline.addEventListener("wheel", (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || !event.deltaY ||
            Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 :
          event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? timeline.clientWidth : 1;
        const before = timeline.scrollLeft;
        timeline.scrollLeft += event.deltaY * unit;
        if (timeline.scrollLeft !== before) event.preventDefault();
      }, { passive: false });
      const detail = el("div", { className: "ops-detail" });
      const fileRow = el("div");
      card.prepend(detail);
      list.append(timeline, card);
      const showFile = (b: BackupItem) => {

        const row = el("div", { className: "key-row" });
        const date = new Date(b.created_at);
        const when = date.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" })
          + " · " + date.toLocaleTimeString("ru-RU");
        row.append(el("div", { className: "key-row__meta" }, [
          el("strong", {}, [when]),
          el("span", { className: "field__hint" }, [`${b.filename} · ${fmtBytes(b.size)}`]),
        ]));
        const dlBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Скачать"]);
        dlBtn.addEventListener("click", () => void doDownload(b, dlBtn));
        const restoreBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Восстановить БД"]);
        restoreBtn.addEventListener("click", () => void doRestore(b, restoreBtn));
        const delBtn = el("button", { type: "button", className: "btn btn--sm backup-delete" }, ["Удалить"]);
        delBtn.addEventListener("click", () => void doDelete(b, delBtn));
        row.append(el("div", { className: "btn-row" }, [dlBtn, restoreBtn, delBtn]));
        fileRow.replaceChildren(row);
      };
      for (const [day, items] of days) {
        const last = items[items.length - 1];
        const date = new Date(last.created_at);
        const tile = el("button", { type: "button", title: day }, [
          date.toLocaleDateString("ru-RU", { day: "numeric", month: "short" }),
          el("small", {}, [items.length > 1 ? items.length + " шт." :
            date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })]),
        ]);
        tile.onclick = () => {
          timeline.querySelector("[aria-pressed=true]")?.setAttribute("aria-pressed", "false");
          tile.setAttribute("aria-pressed", "true");
          revealBackupDay(tile);
          detail.replaceChildren(fileRow);
          showFile(last);
          if (items.length > 1) {
            const files = el("select", { className: "select" }) as HTMLSelectElement;
            files.setAttribute("aria-label", "Копия за " + day);
            for (const item of [...items].reverse()) {
              files.append(new Option(new Date(item.created_at).toLocaleTimeString("ru-RU") + " · " + item.filename, item.filename));
            }
            files.onchange = () => {
              showFile(items[items.length - 1 - files.selectedIndex]);
            };
            detail.prepend(files);
          }
        };
        timeline.append(tile);
        if (timeline.children.length === days.size) tile.click();
      }

    } catch (e) {
      status.replaceChildren();
      list.replaceChildren();
      hint.textContent = e instanceof Error ? e.message : String(e);
    }
  };

  const doDownload = async (b: BackupItem, btn: HTMLButtonElement) => {
    btn.disabled = true;
    try {
      const res = await fetch(`${API}/backups/${encodeURIComponent(b.filename)}/download`, {
        headers: apiHeaders(false),
      });
      await throwIfNotOk(res);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = el("a", { href: url, download: b.filename }) as HTMLAnchorElement;
      document.body.append(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      btn.disabled = false;
    }
  };

  const doDelete = async (b: BackupItem, btn: HTMLButtonElement) => {
    if (!await confirmMaintenance("Удалить", `Удалить копию «${b.filename}»? Действие необратимо.`)) return;
    btn.disabled = true;
    try {
      await fetchDelete(`/backups/${encodeURIComponent(b.filename)}`);
      showToast("Копия удалена");
      await reload();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
      btn.disabled = false;
    }
  };

  const doRestore = async (b: BackupItem, btn: HTMLButtonElement) => {
    if (
      !await confirmMaintenance("Восстановить БД",
        `Восстановить БД из «${b.filename}»?\n\nТекущие данные будут перезаписаны этим снимком. ` +
          "Действие необратимо.",
      )
    )
      return;
    btn.disabled = true;
    try {
      await fetchJson("/backups/restore", {
        method: "POST",
        body: JSON.stringify({ filename: b.filename }),
      });
      showToast("БД восстановлена из копии");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      btn.disabled = false;
    }
  };

  createBtn.addEventListener("click", async () => {
    createBtn.disabled = true;
    try {
      const res = await fetchJson<{ filename: string; size: number }>("/backups", { method: "POST" });
      showToast(`Копия создана: ${res.filename}`);
      await reload();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      createBtn.disabled = false;
    }
  });

  void reload();
  return panel;
}

type AuditItem = {
  id: number;
  created_at: string;
  actor: string;
  role: string;
  method: string;
  path: string;
  status: number;
  ip: string;
  summary: string;
};

function auditStatusClass(status: number): string {
  if (status >= 400) return "audit-status--err";
  if (status >= 300) return "audit-status--warn";
  return "audit-status--ok";
}

function auditBadge(status: number) {
  const labels: Record<number, string> = {
    200: "OK", 201: "Создано", 202: "Принято", 204: "Без содержимого",
    400: "Ошибка запроса", 401: "Нужен вход", 403: "Нет доступа",
    404: "Не найдено", 409: "Конфликт", 422: "Ошибка данных", 500: "Ошибка сервера",
  };
  const label = labels[status] ?? (status >= 400 ? "Ошибка" : status >= 300 ? "Перенаправление" : "Успешно");
  return el("span", { className: "audit-status " + auditStatusClass(status) }, [status + " · " + label]);
}

function openAuditEntry(entries: AuditItem[], index: number) {
  const body = el("div", { className: "log-detail" });
  const dialog = settingsDialog("Подробности записи", body);
  dialog.classList.add("log-drawer");
  const info = el("div", {});
  info.setAttribute("aria-live", "polite");
  const prev = el("button", { type: "button", className: "btn", title: "Предыдущая запись" }, ["←"]);
  const next = el("button", { type: "button", className: "btn", title: "Следующая запись" }, ["→"]);
  const copy = el("button", { type: "button", className: "btn" }, ["Скопировать запись"]);
  const feedback = el("div", { role: "status", className: "field__hint" });
  body.append(info, el("div", { className: "log-tools" }, [copy, prev, next]), feedback);

  function select(i: number) {
    if (!entries[i]) return;
    index = i;
    const r = entries[i];
    feedback.replaceChildren();
    prev.disabled = i === 0;
    next.disabled = i === entries.length - 1;
    info.replaceChildren(
      el("div", { className: "ops-head" }, [
        el("span", { className: "field__hint" }, ["Запись №" + r.id]), auditBadge(r.status),
      ]),
      el("h3", {}, [r.summary || "Запрос к API"]),
      settingsFact("Дата и время", r.created_at ? new Date(r.created_at).toLocaleString("ru-RU") : "—"),
      settingsFact("Пользователь", r.actor || "—"),
      settingsFact("Роль", r.role || "—"),
      settingsFact("IP-адрес", r.ip || "—"),
      el("div", { className: "log-request" }, [el("strong", {}, [r.method]), el("code", {}, [r.path])]),
    );
  }
  prev.onclick = () => select(index - 1);
  next.onclick = () => select(index + 1);
  dialog.onkeydown = e => {
    if (e.target instanceof HTMLTextAreaElement) return;
    if (e.key === "ArrowLeft") select(index - 1);
    if (e.key === "ArrowRight") select(index + 1);
  };
  copy.onclick = async () => {
    const entry = entries[index];
    const text = JSON.stringify(entry, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      if (entries[index] === entry) feedback.textContent = "Запись скопирована";
    } catch {
      if (entries[index] !== entry) return;
      const field = document.createElement("textarea");
      field.readOnly = true;
      field.value = text;
      feedback.replaceChildren("Скопируйте выделенный текст вручную", field);
      field.select();
    }
  };
  select(index);
}

function mountAuditPanel(scope: "personal" | "admin"): HTMLElement {
  const personal = scope === "personal";
  const count = el("span", { className: "field__hint", role: "status" }, ["Загрузка…"]);
  const query = el("input", { type: "search", placeholder: "Поиск по действию, IP, пути или ID" });
  const actor = el("select", { className: "select" });
  const result = el("select", { className: "select" });
  query.setAttribute("aria-label", "Поиск по журналу");
  actor.setAttribute("aria-label", "Пользователь");
  result.setAttribute("aria-label", "Результат");
  actor.append(new Option("Все пользователи", ""));
  for (const [v, title] of [["", "Все результаты"], ["2", "Успешные"], ["3", "Перенаправления"], ["4", "Ошибки"]]) {
    result.append(new Option(title, v));
  }
  const list = el("div", { className: "panel log-stream" });
  const error = el("div", { role: "alert", className: "log-error" });
  const panel = el("section", { className: "log-view" }, [
    el("div", { className: "ops-head" }, [
      ...(personal ? [] : [el("strong", {}, ["Журнал действий"])]),
      count, refreshIconBtn(() => void reload()),
    ]),
    el("div", { className: "log-tools" }, [query, ...(personal ? [] : [actor]), result]), error, list,
  ]);
  let rows: AuditItem[] = [];
  function render() {
    const term = query.value.trim().toLowerCase().replace(/^№/, "");
    const filtered = rows.filter(r =>
      (!actor.value || r.actor === actor.value) &&
      (!result.value || Math.min(Math.floor(r.status / 100), 4) === Number(result.value)) &&
      (!term || [r.id, r.actor, r.role, r.ip, r.method, r.path, r.summary, r.status].join(" ").toLowerCase().includes(term)));
    count.textContent = `Показано ${filtered.length} из ${rows.length}${personal ? "" : " · последние 200 действий"}`;
    list.replaceChildren();
    if (!filtered.length) list.append(el("p", { className: "field__hint" }, [
      rows.length ? "По этим фильтрам записей нет" : "Журнал пуст",
    ]));
    let day = "";
    filtered.forEach((r, i) => {
      const date = r.created_at ? new Date(r.created_at) : null;
      const label = date?.toLocaleDateString("ru-RU", {
        day: "numeric", month: "long", year: "numeric", weekday: "long",
      }) ?? "Дата неизвестна";
      if (day !== label) {
        list.append(el("h3", {}, [label]));
        day = label;
      }
      const button = el("button", { type: "button", className: "log-entry" }, [
        el("time", {}, [date?.toLocaleTimeString("ru-RU") ?? "—"]),
        el("span", { className: "log-dot " + auditStatusClass(r.status) }),
        el("span", { className: "log-caption" }, [
          el("strong", {}, [r.summary || "Запрос к API"]),
          el("small", {}, [[r.actor || "—", r.method + " " + r.path].join(" · ")]),
        ]),
        auditBadge(r.status),
      ]);
      button.onclick = () => openAuditEntry(filtered, i);
      list.append(button);
    });
  }
  query.oninput = actor.onchange = result.onchange = render;
  let loading = false;
  async function reload() {
    if (loading) return;
    loading = true;
    try {
      rows = await fetchJson<AuditItem[]>(personal ? "/auth/me/audit?limit=20" : "/audit?limit=200");
      if (!personal) {
        const selected = actor.value;
        const names = [...new Set(rows.map(r => r.actor).filter(Boolean))].sort();
        actor.replaceChildren(new Option("Все пользователи", ""), ...names.map(n => new Option(n, n)));
        if (names.includes(selected)) actor.value = selected;
        repaintSelectLabel(actor);
      }
      error.textContent = "";
      render();
    } catch (e) {
      count.textContent = "Не удалось обновить журнал";
      error.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }
  void reload();
  return panel;
}

function showNewKeyDialog(key: string): void {
  const overlay = el("div", { className: "modal-overlay" });
  const dialog = el("div", { className: "modal-dialog", role: "dialog", "aria-modal": "true" });
  const keyBox = el("pre", { className: "def-list__magnet new-key-box" });
  keyBox.textContent = key;
  const copyBtn = el("button", { type: "button", className: "btn btn--sm" }, ["Скопировать"]);
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(key);
      showToast("Скопировано");
    } catch {
      showToast("Не удалось скопировать", true);
    }
  });
  const closeBtn = el("button", { type: "button", className: "btn btn--primary" }, ["Готово"]);
  closeBtn.addEventListener("click", () => void dismiss());
  dialog.append(
    el("h2", { className: "modal-title" }, ["Новый ключ создан"]),
    el("p", { className: "modal-text" }, ["Сохраните ключ сейчас — позже он не отобразится."]),
    keyBox,
    el("div", { className: "modal-actions" }, [copyBtn, closeBtn]),
  );
  overlay.append(dialog);
  const dismiss = presentModal(overlay);
}

/** «1 Гбит/с» из ёмкости в битах/с — для подписи к шкале утилизации канала. */
function fmtBitRate(bps: number): string {
  if (!bps || bps <= 0) return "—";
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(bps % 1_000_000_000 ? 1 : 0)} Гбит/с`;
  if (bps >= 1_000_000) return `${Math.round(bps / 1_000_000)} Мбит/с`;
  return `${Math.round(bps / 1000)} Кбит/с`;
}

type WanTotals = {
  rate: number;
  torrentRate: number;
  fileRate: number;
  transferred: number;
  peers: number;
  active: number;
  online: number;
  total: number;
};

function engineSideRate(
  st: EngineSessionStats | undefined,
  fileBps: number,
  side: NetworkSide,
): { torrent: number; files: number; total: number } {
  if (side === "uploaded") {
    const torrent = st?.error ? 0 : (st?.total_uploaded ?? 0);
    return { torrent, files: 0, total: torrent };
  }
  const torrent = side === "up" ? (st?.upload_rate ?? 0) : (st?.download_rate ?? 0);
  const files = side === "down" ? fileBps : 0;
  return { torrent, files, total: torrent + files };
}

function sumEngines(
  ids: string[],
  byEngine: Record<string, EngineSessionStats>,
  fileInbound: Record<string, number>,
  side: NetworkSide,
): WanTotals {
  const acc: WanTotals = {
    rate: 0,
    torrentRate: 0,
    fileRate: 0,
    transferred: 0,
    peers: 0,
    active: 0,
    online: 0,
    total: ids.length,
  };
  for (const id of ids) {
    const st = byEngine[id];
    const r = engineSideRate(st, fileInbound[id] ?? 0, side);
    if ((!st || st.error) && r.total <= 0) continue;
    if (st && !st.error) {
      acc.online += 1;
      acc.transferred += side === "down" ? (st.total_downloaded ?? 0) : (st.total_uploaded ?? 0);
      acc.peers += st.peers ?? 0;
      acc.active += st.torrents_active ?? 0;
    }
    acc.rate += r.total;
    acc.torrentRate += r.torrent;
    acc.fileRate += r.files;
  }
  return acc;
}

function channelBarTone(wanId: string): "accent" | "wan2" {
  return wanId === "wan2" ? "wan2" : "accent";
}

function meterRow(pct: number, tone: "accent" | "wan2" | "warn" | "danger"): HTMLElement {
  const fill = el("span", { className: `wan-meter__fill wan-meter__fill--${tone}` });
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  return el("span", { className: "wan-meter" }, [fill]);
}

type MiniChartSlot = { wrap: HTMLElement; unbind: () => void; tag: string; period: HistoryPeriod };

function miniChartTag(history: UploadedHistory, wanId: string): string {
  return [
    history.period,
    history.last_sampled_at ?? "",
    history.buckets.length,
    history.total.wan[wanId] ?? 0,
  ].join("|");
}

/** Мини-график канала: ось, подписи, тултип. Кэш, чтобы живой WS не сбрасывал наведение. */
function takeMiniChart(
  cache: Map<string, MiniChartSlot> | undefined,
  history: UploadedHistory,
  wanId: string,
  engines: string[],
  verb = "отдано",
): HTMLElement {
  const tag = `${miniChartTag(history, wanId)}|${verb}`;
  const prev = cache?.get(wanId);
  if (prev && prev.tag === tag) return prev.wrap;

  // Прежний график канала: тот же период — клетки плавно меняют цвет на месте,
  // иначе (первая отрисовка / смена периода) — заполнение снизу вверх.
  const prevSvg = prev?.wrap.querySelector<SVGSVGElement>("svg.upload-chart") ?? null;
  const prevFills = prev && prev.period === history.period ? farmCellFills(prevSvg) : null;
  prev?.unbind();
  const wrap = el("div", { className: "wan-card__mini" });
  const chartBox = el("div", { className: "wan-card__chart" });
  const tip = el("div", { className: "upload-tip" }) as HTMLElement;
  tip.hidden = true;
  let unbindHover: (() => void) | null = null;
  let stopGrow: () => void = () => {};
  const draw = (first: boolean) => {
    stopGrow();
    unbindHover?.();
    tip.hidden = true;
    const svg = renderMiniChart(history, wanId, chartBox.clientWidth, window.devicePixelRatio || 1);
    chartBox.replaceChildren(svg);
    alignCellStage(svg);
    unbindHover = bindMiniHover(svg, history, wanId, engines, tip, fmtBytes);
    if (first) {
      if (prevFills && prevFills.size) morphFarmCells(prevFills, svg);
      else stopGrow = growCells(svg);
    }
    if (first && chartBox.scrollWidth > chartBox.clientWidth) chartBox.scrollLeft = chartBox.scrollWidth;
  };
  const unwatch = watchCellBox(chartBox, draw);
  wrap.append(
    chartBox,
    el("div", { className: "wan-card__chart-note" }, [
      `${verb} ${periodPhrase(history.period)}: ${fmtBytes(history.total.wan[wanId] ?? 0)}`,
    ]),
    tip,
  );
  const unbind = () => {
    unwatch();
    stopGrow();
    unbindHover?.();
  };
  cache?.set(wanId, { wrap, unbind, tag, period: history.period });
  return wrap;
}

function renderUploadedCharts(
  data: NetworkLinksOut,
  history: UploadedHistory,
  cache: Map<string, MiniChartSlot>,
  title = "Отдача за период",
  verb = "отдано",
): HTMLElement {
  const frame = el("section", { className: "wan-charts" });
  const since = history.first_sampled_at
    ? `учёт с ${new Date(history.first_sampled_at).toLocaleString("ru-RU", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })}`
    : "";
  frame.append(
    el("div", { className: "wan-charts__head" }, [
      el("div", { className: "wan-charts__title-wrap" }, [
        el("div", { className: "wan-charts__title" }, [title]),
        since ? el("div", { className: "wan-charts__since" }, [since]) : "",
      ]),
      el("div", { className: "wan-charts__sub" }, [periodPhrase(history.period)]),
    ]),
  );
  const grid = el("div", { className: "wan-charts__grid" });
  for (const link of data.links) {
    const cell = el("div", { className: "wan-charts__cell", "data-wan": link.id });
    cell.append(
      el("div", { className: "wan-charts__wan" }, [link.name]),
      takeMiniChart(cache, history, link.id, link.engines, verb),
    );
    grid.append(cell);
  }
  frame.append(grid);
  return frame;
}

/** Строка движка внутри карточки канала: скорость или объём, доля внутри канала, пиры, активные. */
/** Скелет карточек по реальной раскладке каналов: до первой статистики, а не «офлайн». */
function wanLinksSkeleton(data: NetworkLinksOut): HTMLElement[] {
  const rows = data.links.map((l) => Math.max(1, l.engines.length));
  if (data.unassigned.length) rows.push(data.unassigned.length);
  return wanCardsSkeleton(rows.length ? rows : [6, 3]);
}

function staleTitle(st: EngineSessionStats | undefined): string {
  return `Движок не ответил вовремя (${st?.stale_age ?? 0} с назад были данные) - показаны последние известные`;
}

function wanEngineRow(
  id: string,
  st: EngineSessionStats | undefined,
  linkRate: number,
  fileBps: number,
  side: NetworkSide,
  wanId: string,
): HTMLElement {
  const r = engineSideRate(st, fileBps, side);
  const offline = (!st || st.error) && r.total <= 0;
  const share = linkRate > 0 ? (r.total / linkRate) * 100 : 0;
  const arrow = side === "down" ? "↓" : "↑";
  const rateEl = el("span", { className: "wan-eng__rate" });
  if (offline) {
    rateEl.append("офлайн");
  } else if (side === "uploaded") {
    rateEl.append(fmtBytes(r.total));
  } else {
    rateEl.append(`${arrow} ${fmtRate(r.total)}`);
    if (r.files > 0) {
      rateEl.append(el("span", { className: "wan-eng__files" }, [`файлы ${fmtRate(r.files)}`]));
    }
  }
  const stale = !offline && Boolean(st?.stale);
  const row = el("div", {
    className: `wan-eng${offline ? " wan-eng--off" : ""}${stale ? " wan-eng--stale" : ""}`,
    "data-engine": id,
  });
  if (stale) row.title = staleTitle(st);
  const barEl = el("span", { className: "wan-eng__bar" }, [
    meterRow(share, channelBarTone(wanId)),
  ]);
  if (st?.creator_upload_hold) {
    const capKb = Math.round((st.creator_upload_hold_bps || 0) / 1024);
    barEl.append(
      el("span", {
        className: "wan-eng__hold",
        title: `отдача ограничена ${capKb} КБ/с на время хеша`,
      }, ["хеш"]),
    );
  }
  row.append(
    el("span", { className: "wan-eng__id" }, [id]),
    rateEl,
    barEl,
    el("span", { className: "wan-eng__share" }, [offline ? "—" : `${share.toFixed(0)}%`]),
    el("span", { className: "wan-eng__peers" }, [offline ? "—" : `${st?.peers ?? 0} пиров`]),
    el("span", { className: "wan-eng__act" }, [offline ? "—" : `${st?.torrents_active ?? 0} акт.`]),
  );
  return row;
}

function wanCard(
  title: string,
  subtitle: string,
  engines: string[],
  byEngine: Record<string, EngineSessionStats>,
  capacityBps: number,
  totalRate: number,
  fileInbound: Record<string, number>,
  side: NetworkSide,
  wanId = "",
): HTMLElement {
  const t = sumEngines(engines, byEngine, fileInbound, side);
  const volume = side === "uploaded";
  // скорости — байты/с, ёмкость канала — биты/с, поэтому множитель 8.
  // Для «всего отдано» ёмкость канала не применима — это счётчик, не скорость.
  const util = !volume && capacityBps > 0 ? ((t.rate * 8) / capacityBps) * 100 : null;
  const share = totalRate > 0 ? (t.rate / totalRate) * 100 : 0;
  const tone: "accent" | "wan2" | "warn" | "danger" =
    util == null || util < 70 ? channelBarTone(wanId) : util < 90 ? "warn" : "danger";
  const arrow = side === "down" ? "↓" : "↑";
  const shareLabel =
    side === "up" ? "от общей отдачи" : side === "down" ? "от общего скачивания" : "от всего отдано";
  const xferLabel = side === "down" ? "принято" : "отдано";
  const headline = volume ? fmtBytes(t.transferred) : `${arrow} ${fmtRate(t.rate)}`;

  const card = el("section", { className: "wan-card", "data-wan": wanId });
  const rateBlock = el("div", { className: "wan-card__rate" }, [
    el("span", { className: "wan-card__rate-val" }, [headline]),
    el("span", { className: "wan-card__rate-share" }, [`${share.toFixed(0)}% ${shareLabel}`]),
  ]);
  if (side === "down" && t.fileRate > 0) {
    rateBlock.append(
      el("span", { className: "wan-card__rate-files" }, [
        `торрент ${fmtRate(t.torrentRate)} · файлы ${fmtRate(t.fileRate)}`,
      ]),
    );
  }
  card.append(
    el("div", { className: "wan-card__head" }, [
      el("div", { className: "wan-card__title" }, [title]),
      el("div", { className: "wan-card__sub" }, [subtitle]),
    ]),
    rateBlock,
  );

  if (volume) {
    card.append(
      el("div", { className: "wan-card__util" }, [
        meterRow(share, channelBarTone(wanId)),
        el("div", { className: "wan-card__util-note" }, [`${share.toFixed(1)}% от всего отдано`]),
      ]),
    );
  } else if (util != null) {
    card.append(
      el("div", { className: "wan-card__util" }, [
        meterRow(util, tone),
        el("div", { className: "wan-card__util-note" }, [
          `${util.toFixed(1)}% канала · ёмкость ${fmtBitRate(capacityBps)}`,
        ]),
      ]),
    );
  }

  card.append(
    el("div", { className: "wan-card__meta" }, [
      el("span", {}, [`${t.online}/${t.total} движков`]),
      el("span", {}, [`${t.peers} пиров`]),
      el("span", {}, [`${t.active} активных раздач`]),
      ...(volume ? [] : [el("span", {}, [`${xferLabel} ${fmtBytes(t.transferred)}`])]),
    ]),
  );

  const rows = el("div", { className: "wan-engines" });
  const sorted = [...engines].sort((a, b) => {
    const ra = engineSideRate(byEngine[a], fileInbound[a] ?? 0, side).total;
    const rb = engineSideRate(byEngine[b], fileInbound[b] ?? 0, side).total;
    return rb - ra;
  });
  for (const id of sorted) {
    rows.append(wanEngineRow(id, byEngine[id], t.rate, fileInbound[id] ?? 0, side, wanId));
  }
  card.append(rows);
  return card;
}

function renderWanCards(
  data: NetworkLinksOut,
  stats: SessionStats | null,
  side: NetworkSide,
): HTMLElement[] {
  const byEngine = stats?.by_engine ?? {};
  const fileInbound = side === "down" ? fileUploadInboundByEngine() : {};
  let totalRate = 0;
  for (const id of Object.keys(byEngine)) {
    const st = byEngine[id];
    if (!st || st.error) continue;
    totalRate += engineSideRate(st, fileInbound[id] ?? 0, side).total;
  }
  for (const [id, bps] of Object.entries(fileInbound)) {
    if (!byEngine[id] || byEngine[id].error) totalRate += bps;
  }
  const cards = data.links.map((l) =>
    wanCard(
      l.name,
      [l.router, l.wan_ip].filter(Boolean).join(" · "),
      l.engines,
      byEngine,
      l.capacity_bps,
      totalRate,
      fileInbound,
      side,
      l.id,
    ),
  );
  if (data.unassigned.length) {
    cards.push(
      wanCard(
        "Вне карты",
        "подсеть не сопоставлена каналу",
        data.unassigned,
        byEngine,
        0,
        totalRate,
        fileInbound,
        side,
        "unassigned",
      ),
    );
  }
  return cards;
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/"/g, "");
}

function scrollToNetworkEngine(cardsHost: HTMLElement): void {
  const engineId = routeEngineId();
  if (!engineId) return;
  const row = cardsHost.querySelector<HTMLElement>(`.wan-eng[data-engine="${cssEscape(engineId)}"]`);
  (row ?? cardsHost.querySelector<HTMLElement>(`.wan-card`))?.scrollIntoView({ block: "nearest" });
}

function mountNetworkShell(root: HTMLElement): void {
  const route = parseRoute();
  const side: NetworkSide = route.view === "network" ? route.side : "up";
  const back = navLink("← Назад к списку", () => setHashList());
  const hint =
    side === "up"
      ? "Отдача в разрезе каналов и движков"
      : side === "down"
        ? "Скачивание в разрезе каналов и движков"
        : side === "uploaded"
          ? "Всего отдано в разрезе каналов и движков"
          : "Отдача фермы за день, неделю и месяц";
  const title =
    side === "up" ? "Отдача" : side === "down" ? "Скачивание" : side === "uploaded" ? "Всего отдано" : "История";
  const header = overviewHeader(title, hint);
  prefetchOverviewData(side);
  const histMetric = side === "down" ? "downloaded" : "uploaded";
  const cachedLinks = peekNetworkLinks();
  const cachedHist = peekUploadedHistory(getHistoryPeriod(), histMetric);
  const host = el("div", { className: "wan-grid" });
  const historyHost = el("section", { className: "upload-history upload-history--page" });
  const chartsHost = el("div", { className: "wan-charts-host" });
  if (side !== "history" && !cachedLinks) {
    host.replaceChildren(...wanCardsSkeleton());
    revealKids(host);
  }
  if (side === "history" && !cachedHist) {
    fillHistorySkeleton(historyHost);
    revealKids(historyHost);
  } else if (side !== "history" && !cachedHist) {
    chartsHost.replaceChildren(chartsSkeleton());
    revealKids(chartsHost);
  }
  const note = el("p", { className: "wan-note" }, [
    side === "up"
      ? "Скорости — payload libtorrent, без протокольного оверхеда: фактическая загрузка канала выше на 5–15%."
      : side === "down"
        ? "Торрент — payload libtorrent. «Файлы» — очередь меню «Файл» (браузер → этот движок), тоже входящий трафик на канал. Оверхед протокола не учтён."
        : side === "uploaded"
          ? "Счётчик — payload libtorrent за текущую инкарнацию на движке (all_time_upload). Совпадает с чипом «Всего отдано» в шапке. В списке раздач колонка «Отдано» — накопитель БД: он переживает перенос, этот экран — нет. Графики периода — в рамке под карточками; наведение на столбик показывает интервал, долю и движки."
          : "Столбик — дельта за корзину из своих сэмплов (раз в 15 минут), не колонка «Отдано» в списке и не живой накопитель на «Всего отдано».",
  ]);
  if (side === "history") {
    root.append(back, header, historyHost, note);
  } else {
    root.append(back, header, host, chartsHost, note);
  }

  let links: NetworkLinksOut | null = cachedLinks;
  let lastHistory: UploadedHistory | null = cachedHist;
  let historyPeriod: HistoryPeriod = getHistoryPeriod();
  let unbindFarmHover: (() => void) | null = null;
  let stopChartMorph: (() => void) | null = null;
  let paintedPeriod: HistoryPeriod | null = null;
  let paintedFresh = false;
  const chartBox = el("div", { className: "upload-history__chart" });
  const tip = el("div", { className: "upload-tip" }) as HTMLElement;
  tip.hidden = true;
  const miniCache = new Map<string, MiniChartSlot>();
  let didFocusScroll = false;
  let cardsRevealed = Boolean(cachedLinks);
  // До первого ответа /session/stats (или WS) движки не «офлайн», а «загрузка».
  let statsSettled = Boolean(lastSessionStats);

  const paint = (stats: SessionStats | null) => {
    const now = parseRoute();
    if (now.view !== "network" || now.side !== side || links === null) return;
    if (stats) {
      lastSessionStats = stats;
      statsSettled = true;
    }
    const eff = stats ?? lastSessionStats;
    if (!eff && !statsSettled) {
      if (host.dataset.sk !== "links") {
        host.dataset.sk = "links";
        host.replaceChildren(...wanLinksSkeleton(links));
        revealKids(host);
      }
      return;
    }
    delete host.dataset.sk;
    host.replaceChildren(...renderWanCards(links, eff, side));
    if (!cardsRevealed) {
      cardsRevealed = true;
      revealKids(host);
    }
    if (!didFocusScroll) {
      scrollToNetworkEngine(host);
      didFocusScroll = true;
    }
  };

  const paintCharts = () => {
    if (side === "history" || !links || !lastHistory) return;
    const tag = `${side}|${lastHistory.period}|${lastHistory.last_sampled_at ?? ""}|${lastHistory.buckets.length}`;
    if (chartsHost.dataset.tag === tag && chartsHost.querySelector(".wan-charts")) return;
    chartsHost.dataset.tag = tag;
    const down = side === "down";
    chartsHost.replaceChildren(
      renderUploadedCharts(
        links,
        lastHistory,
        miniCache,
        down ? "Скачивание за период" : "Отдача за период",
        down ? "принято" : "отдано",
      ),
    );
  };

  const paintHistory = () => {
    if (side !== "history") return;
    unbindFarmHover?.();
    unbindFarmHover = null;
    const segs = periodSegs();
    const since = lastHistory?.first_sampled_at
      ? `учёт с ${new Date(lastHistory.first_sampled_at).toLocaleString("ru-RU", {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })}`
      : "";
    const head = el("div", { className: "upload-history__head" }, [
      el("div", { className: "upload-history__title-wrap" }, [
        el("div", { className: "upload-history__title" }, ["Отдача за период"]),
        since ? el("div", { className: "upload-history__since" }, [since]) : "",
      ]),
      segs,
    ]);

    const stats = el("div", { className: "upload-history__stats" });
    const wans = el("div", { className: "upload-history__wans" });
    const facts = el("div", { className: "upload-history__facts" });
    if (lastHistory) {
      const hist = lastHistory;
      const cur = hist.total.farm;
      const prev = hist.previous_total.farm;
      const hero = el("div", { className: "upload-history__hero" }, [
        el("div", { className: "upload-history__total" }, [fmtBytes(cur)]),
        el("div", { className: "upload-history__total-sub" }, [periodPhrase(hist.period)]),
      ]);
      const cmp =
        prev <= 0
          ? "прошлого периода ещё нет"
          : `${cur >= prev ? "+" : "−"}${fmtBytes(Math.abs(cur - prev))} · ${cur >= prev ? "+" : ""}${(((cur - prev) / prev) * 100).toFixed(0)}% ${previousPhrase(hist.period)}`;
      hero.append(el("div", { className: "upload-history__cmp" }, [cmp]));
      stats.append(hero);

      const wanIds = ["wan1", "wan2"].filter((id) => id in hist.total.wan || hist.buckets.some((b) => id in b.wan));
      const wanBar = el("div", { className: "upload-history__share" });
      for (const id of wanIds.length ? wanIds : ["wan1", "wan2"]) {
        const val = hist.total.wan[id] ?? 0;
        const pct = cur > 0 ? (val / cur) * 100 : 0;
        const cell = el("div", { className: `upload-history__wan upload-history__wan--${id}` }, [
          el("div", { className: "upload-history__wan-val" }, [fmtBytes(val)]),
          el("div", { className: "upload-history__wan-lab" }, [`${wanName(id)} · ${pct.toFixed(0)}%`]),
        ]);
        wans.append(cell);
        const fill = el("span", { className: `upload-history__share-seg upload-history__share-seg--${id}` });
        fill.style.width = `${Math.max(0, pct)}%`;
        wanBar.append(fill);
      }
      stats.append(wans);

      const covered = hist.buckets.filter(bucketSampled);
      const peak = covered.reduce<(typeof covered)[0] | null>((acc, b) => (!acc || b.farm > acc.farm ? b : acc), null);
      const avg = covered.length ? cur / covered.length : 0;
      const bits: string[] = [];
      if (peak && peak.farm > 0) {
        bits.push(`пик ${bucketRangeLabel(peak.t, hist.period)} · ${fmtBytes(peak.farm)}`);
      }
      if (covered.length) {
        bits.push(`среднее ${fmtBytes(avg)}/${avgUnit(hist.period)}`);
      }
      const first = hist.first_sampled_at ? new Date(hist.first_sampled_at).getTime() : 0;
      const last = hist.last_sampled_at ? new Date(hist.last_sampled_at).getTime() : 0;
      if (cur > 0 && last > first) {
        bits.push(`${fmtRate(cur / ((last - first) / 1000))} средняя`);
      }
      if (!covered.length) bits.push("график заполнится после следующих сэмплов (раз в 15 минут)");
      facts.append(bits.join(" · ") || "данных ещё нет");
      stats.append(wanBar);
    } else {
      facts.append("График заполнится после первых сэмплов (раз в 15 минут).");
    }

    const legend = el("div", { className: "upload-history__legend" }, [
      el("span", { className: "upload-history__swatch upload-history__swatch--wan1" }, ["WAN1"]),
      el("span", { className: "upload-history__swatch upload-history__swatch--wan2" }, ["WAN2"]),
      el("span", { className: "upload-history__swatch upload-history__swatch--empty" }, ["нет данных"]),
    ]);
    // Рамка графика живёт между перерисовками: старый SVG — источник геометрии
    // для плавного перехода к новым данным / периоду.
    const prevSvg = chartBox.querySelector<SVGSVGElement>("svg.upload-chart");
    stopChartMorph?.();
    stopChartMorph = null;
    const prevFills = farmCellFills(prevSvg);
    const prevScroll = chartBox.scrollLeft;
    chartBox.replaceChildren();
    tip.hidden = true;
    // Ширину меряем на живом узле: карточку собираем до отрисовки графика.
    historyHost.removeAttribute("aria-busy");
    historyHost.replaceChildren(head, stats, legend, chartBox, facts, tip);
    if (lastHistory) {
      const svg = mountFarmChart(chartBox, lastHistory);
      unbindFarmHover = bindFarmHover(svg, lastHistory, tip, fmtBytes);
      // Первая отрисовка и смена периода — «квадратики» заполняются снизу вверх
      // (общий clipPath, один rAF). Фоновое
      // обновление — только твин высоты на месте, без повторного роста.
      const regrow = paintedPeriod === null || paintedPeriod !== lastHistory.period;
      paintedFresh = regrow;
      paintedPeriod = lastHistory.period;
      if (regrow) {
        if (!reducedMotion()) growFarmBars(svg);
      } else {
        morphFarmCells(prevFills, svg);
      }
    }
    watchFarmResize(chartBox, () => {
      if (!lastHistory || side !== "history") return;
      cancelFarmGrow();
      unbindFarmHover?.();
      tip.hidden = true;
      const svg = mountFarmChart(chartBox, lastHistory);
      unbindFarmHover = bindFarmHover(svg, lastHistory, tip, fmtBytes);
    });
    // Телефон: график листается — по умолчанию показываем свежие столбики справа.
    if (chartBox.scrollWidth > chartBox.clientWidth) {
      chartBox.scrollLeft = paintedFresh ? chartBox.scrollWidth : prevScroll;
    }
    paintedFresh = false;
  };

  // Переключатель периода — тот же, что «Раздачи / Объём / …» в шапке: те же
  // классы и тот же скользящий индикатор (bindSlidingTabs). Узел один на весь
  // экран, поэтому индикатор едет, а не появляется заново.
  let periodBar: HTMLElement | null = null;
  function periodSegs(): HTMLElement {
    if (periodBar) {
      for (const b of periodBar.querySelectorAll<HTMLElement>(".wan-tab")) {
        const on = b.dataset.period === historyPeriod;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-selected", on ? "true" : "false");
      }
      return periodBar;
    }
    const bar = el("div", { className: "wan-tabs wan-tabs--overview", role: "tablist", "aria-label": "Период" });
    bar.append(el("span", { className: "wan-tabs__thumb", "aria-hidden": "true" }));
    for (const p of HISTORY_PERIODS) {
      const btn = el("button", { type: "button", className: "wan-tab", role: "tab" }, [p.label]) as HTMLButtonElement;
      btn.dataset.period = p.id;
      btn.addEventListener("click", () => {
        if (historyPeriod === p.id) return;
        historyPeriod = p.id;
        setHistoryPeriod(p.id);
        periodSegs();
        void loadHistory();
      });
      bar.append(btn);
    }
    periodBar = bar;
    periodSegs();
    bindSlidingTabs(bar);
    return bar;
  }

  // background — тихое обновление по таймеру: без скелетона, при ошибке график
  // остаётся как был. Ответ на устаревший период (переключили, пока ждали) отбрасывается.
  let historyBusy = false;
  const loadHistory = async (background = false) => {
    if (background && historyBusy) return;
    const wantPeriod = historyPeriod;
    if (side !== "history" && side !== "uploaded" && side !== "up" && side !== "down") return;
    const metric = side === "down" ? "downloaded" : "uploaded";
    const cached = peekUploadedHistory(historyPeriod, metric);
    if (cached) {
      lastHistory = cached;
      if (side === "history") {
        // Карточку «проявляем» только в первый раз; при смене периода
        // анимируется лишь рост столбиков.
        const first = paintedPeriod === null;
        paintHistory();
        if (first) revealKids(historyHost);
      } else paintCharts();
    } else if (side === "history" && !background) {
      if (!historyHost.querySelector(".sk--chart")) {
        fillHistorySkeleton(historyHost);
        revealKids(historyHost);
      }
    } else if (!chartsHost.querySelector(".sk")) {
      delete chartsHost.dataset.tag;
      chartsHost.replaceChildren(chartsSkeleton());
      revealKids(chartsHost);
    }
    try {
      historyBusy = true;
      let next: UploadedHistory;
      try {
        next = await loadUploadedHistory(wantPeriod, metric);
      } finally {
        historyBusy = false;
      }
      if (wantPeriod !== historyPeriod) return;
      if (next === lastHistory && cached) return;
      const shown = side !== "history" || Boolean(historyHost.querySelector(".upload-chart"));
      if (
        shown &&
        lastHistory &&
        next.period === lastHistory.period &&
        JSON.stringify(next) === JSON.stringify(lastHistory)
      ) {
        lastHistory = next;
        return;
      }
      lastHistory = next;
    } catch (e) {
      if (wantPeriod !== historyPeriod) return;
      // Фоновое обновление не трогает показанный график; ошибка — только при первой загрузке.
      if (background && lastHistory) return;
      lastHistory = null;
      const msg = e instanceof Error ? e.message : String(e);
      if (side === "history") {
        historyHost.replaceChildren(el("p", { className: "wan-note" }, [msg]));
      } else {
        chartsHost.replaceChildren(el("p", { className: "wan-note" }, [msg]));
      }
      return;
    }
    if (side === "history") {
      paintHistory();
      if (!cached) revealKids(historyHost);
    } else {
      paintCharts();
      if (!cached) revealKids(chartsHost);
    }
  };

  if (cachedLinks && side !== "history") paint(lastSessionStats);
  if (side === "history") {
    void loadHistory();
    startHistoryLive(() => {
      historyMemo.delete(historyCacheKey(historyPeriod, "uploaded"));
      return loadHistory(true);
    });
  }

  void (async () => {
    if (side === "history") return;
    try {
      links = await loadNetworkLinks();
    } catch (e) {
      host.replaceChildren(
        el("p", { className: "wan-note" }, [e instanceof Error ? e.message : String(e)]),
      );
      return;
    }
    if (parseRoute().view !== "network") return;
    if (!cachedLinks) cardsRevealed = false;
    paint(lastSessionStats);
    void loadHistory();

    const tick = async () => {
      if (parseRoute().view !== "network") return;
      const s = await loadSessionStats();
      if (s) paint(s);
      else if (!statsSettled) {
        statsSettled = true;
        paint(null);
      }
      if (parseRoute().view === "network" && !document.hidden) {
        networkPollTimer = setTimeout(() => void tick(), wsAvailable() ? 20000 : 3000);
      }
    };
    void tick();

    networkStatsUnsub = wsSubscribe("stats", (msg) => {
      if (parseRoute().view !== "network") return;
      const d = msg.data as { stats?: SessionStats } | undefined;
      if (d?.stats) paint(d.stats);
    });
    if (side === "down") {
      networkFileRatesUnsub = subscribeFileUploadRates(() => paint(lastSessionStats));
    }
  })();
}

function farmEngineValue(
  id: string,
  side: FarmSide,
): { n: number; extra: number; extraLabel: string; online: boolean; stale?: boolean } {
  const ses = lastSessionStats?.by_engine?.[id];
  const online = Boolean(ses && !ses.error);
  const stale = online && Boolean(ses?.stale);
  const count = catalogTorrentCount(id, online, ses?.torrents);
  if (side === "size") {
    return {
      n: lastEngineSizes?.[id] ?? 0,
      extra: count,
      extraLabel: "раздач",
      online,
      stale,
    };
  }
  return {
    n: count,
    extra: lastEngineSizes?.[id] ?? 0,
    extraLabel: "объём",
    online,
    stale,
  };
}

function farmEngineRow(id: string, side: FarmSide, total: number, wanId: string): HTMLElement {
  const bits = farmEngineValue(id, side);
  const share = total > 0 ? (bits.n / total) * 100 : 0;
  const row = el("button", {
    type: "button",
    className: `wan-eng wan-eng--link${bits.online ? "" : " wan-eng--off"}${bits.stale ? " wan-eng--stale" : ""}`,
    "data-engine": id,
    title: side === "size" ? "Список по объёму" : "Список раздач",
  });
  if (bits.stale) row.title = staleTitle(lastSessionStats?.by_engine?.[id]);
  row.append(
    el("span", { className: "wan-eng__id" }, [id]),
    el("span", { className: "wan-eng__rate" }, [side === "size" ? fmtBytes(bits.n) : fmtInt(bits.n)]),
    el("span", { className: "wan-eng__bar" }, [meterRow(share, channelBarTone(wanId))]),
    el("span", { className: "wan-eng__share" }, [`${share.toFixed(0)}%`]),
    el("span", { className: "wan-eng__peers" }, [
      bits.extraLabel === "объём" ? fmtBytes(bits.extra) : `${fmtInt(bits.extra)} раздач`,
    ]),
    el("span", { className: "wan-eng__act" }, [
      bits.online
        ? `${fmtInt(lastSessionStats?.by_engine?.[id]?.torrents_active ?? 0)} акт.`
        : "нет связи",
    ]),
  );
  row.addEventListener("click", () => {
    listEngineFilter = id;
    lsSet("ui.engine", id);
    if (side === "size") {
      listSort = "size";
      lsSet("ui.sort", listSort);
    }
    setHashList();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  return row;
}

function farmCard(
  title: string,
  subtitle: string,
  engines: string[],
  side: FarmSide,
  total: number,
  wanId: string,
): HTMLElement {
  let n = 0;
  let extra = 0;
  let active = 0;
  let online = 0;
  for (const id of engines) {
    const bits = farmEngineValue(id, side);
    n += bits.n;
    extra += bits.extra;
    if (bits.online) {
      online += 1;
      active += lastSessionStats?.by_engine?.[id]?.torrents_active ?? 0;
    }
  }
  const share = total > 0 ? (n / total) * 100 : 0;
  const card = el("section", { className: "wan-card", "data-wan": wanId });
  card.append(
    el("div", { className: "wan-card__head" }, [
      el("div", { className: "wan-card__title" }, [title]),
      el("div", { className: "wan-card__sub" }, [subtitle]),
    ]),
    el("div", { className: "wan-card__rate" }, [
      el("span", { className: "wan-card__rate-val" }, [side === "size" ? fmtBytes(n) : fmtInt(n)]),
      el("span", { className: "wan-card__rate-share" }, [
        `${share.toFixed(0)}% ${side === "size" ? "от общего объёма" : "от всех раздач"}`,
      ]),
    ]),
    el("div", { className: "wan-card__util" }, [
      meterRow(share, channelBarTone(wanId)),
      el("div", { className: "wan-card__util-note" }, [`${share.toFixed(1)}% ${side === "size" ? "объёма" : "раздач"}`]),
    ]),
    el("div", { className: "wan-card__meta" }, [
      el("span", {}, [`${online}/${engines.length} движков`]),
      el("span", {}, [`${fmtInt(active)} активных`]),
      el("span", {}, [side === "size" ? `${fmtInt(extra)} раздач` : fmtBytes(extra)]),
    ]),
  );
  const rows = el("div", { className: "wan-engines" });
  const sorted = [...engines].sort((a, b) => farmEngineValue(b, side).n - farmEngineValue(a, side).n);
  for (const id of sorted) rows.append(farmEngineRow(id, side, n, wanId));
  card.append(rows);
  return card;
}

function renderFarmCards(data: NetworkLinksOut, side: FarmSide): HTMLElement[] {
  const total = side === "size"
    ? lastTotalContentSize ?? Object.values(lastEngineSizes ?? {}).reduce((a, b) => a + b, 0)
    : lastCatalogTotal ?? lastSessionStats?.torrents ?? 0;
  const cards = data.links.map((l) =>
    farmCard(l.name, [l.router, l.wan_ip].filter(Boolean).join(" · "), l.engines, side, total, l.id),
  );
  if (data.unassigned.length) {
    cards.push(farmCard("Вне карты", "подсеть не сопоставлена каналу", data.unassigned, side, total, "unassigned"));
  }
  return cards;
}

function mountFarmShell(root: HTMLElement): void {
  const route = parseRoute();
  const side: FarmSide = route.view === "farm" ? route.side : "torrents";
  const back = navLink("← Назад к списку", () => setHashList());
  const hint = side === "size"
    ? "Объём раздач в разрезе каналов и движков"
    : "Число раздач в разрезе каналов и движков";
  const header = overviewHeader(side === "size" ? "Объём" : "Раздачи", hint);
  prefetchOverviewData(side);
  const cachedLinks = peekNetworkLinks();
  const host = el("div", { className: "wan-grid" });
  if (!cachedLinks) {
    host.replaceChildren(...wanCardsSkeleton());
    revealKids(host);
  }
  const note = el("p", { className: "wan-note" }, [
    side === "size"
      ? "Объём — сумма размеров контента из списка (facets), не живая сессия. Строка движка открывает список, отсортированный по размеру."
      : "Счётчик раздач — из живой сессии движка. Объём на карточке — из списка. Строка открывает список этого движка.",
  ]);
  root.append(back, header, host, note);

  let links: NetworkLinksOut | null = cachedLinks;
  let cardsRevealed = Boolean(cachedLinks);
  let statsSettled = Boolean(lastSessionStats);
  const paint = () => {
    const now = parseRoute();
    if (now.view !== "farm" || now.side !== side || links === null) return;
    if (!lastSessionStats && !statsSettled) {
      if (host.dataset.sk !== "links") {
        host.dataset.sk = "links";
        host.replaceChildren(...wanLinksSkeleton(links));
        revealKids(host);
      }
      return;
    }
    delete host.dataset.sk;
    host.replaceChildren(...renderFarmCards(links, side));
    if (!cardsRevealed) {
      cardsRevealed = true;
      revealKids(host);
    }
  };
  if (cachedLinks) paint();

  void (async () => {
    try {
      const [data, facets] = await Promise.all([
        loadNetworkLinks(),
        fetchJson<CatalogFacets>("/torrents/facets", { cache: "no-store" }).catch(() => null),
      ]);
      links = data;
      if (facets) rememberCatalog(facets);
    } catch (e) {
      host.replaceChildren(
        el("p", { className: "wan-note" }, [e instanceof Error ? e.message : String(e)]),
      );
      return;
    }
    if (parseRoute().view !== "farm") return;
    paint();

    const tick = async () => {
      if (parseRoute().view !== "farm") return;
      const [s, facets] = await Promise.all([
        loadSessionStats(),
        fetchJson<CatalogFacets>("/torrents/facets", { cache: "no-store" }).catch(() => null),
      ]);
      if (s) lastSessionStats = s;
      if (facets) rememberCatalog(facets);
      statsSettled = true;
      paint();
      if (parseRoute().view === "farm" && !document.hidden) {
        networkPollTimer = setTimeout(() => void tick(), wsAvailable() ? 20000 : 3000);
      }
    };
    void tick();
    networkStatsUnsub = wsSubscribe("stats", (msg) => {
      if (parseRoute().view !== "farm") return;
      const d = msg.data as { stats?: SessionStats } | undefined;
      if (d?.stats) {
        lastSessionStats = d.stats;
        statsSettled = true;
        paint();
      }
    });
  })();
}

function cabinetSeg<T extends string>(
  options: { id: T; label: string }[],
  current: T,
  onPick: (id: T) => void,
): HTMLElement {
  const wrap = el("div", { className: "view-switch cabinet-seg", role: "group" });
  const buttons: { id: T; btn: HTMLButtonElement }[] = [];
  const paint = (id: T) => {
    for (const x of buttons) {
      const on = x.id === id;
      x.btn.classList.toggle("is-active", on);
      x.btn.setAttribute("aria-pressed", String(on));
    }
  };
  for (const opt of options) {
    const btn = el("button", { type: "button", className: "view-switch__btn" }, [opt.label]) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      if (opt.id === current) return;
      current = opt.id;
      paint(current);
      onPick(current);
    });
    buttons.push({ id: opt.id, btn });
    wrap.append(btn);
  }
  paint(current);
  return wrap;
}

function cabinetPrefRow(label: string, control: HTMLElement): HTMLElement {
  const field = control.matches("select, input, [role=group]") ? control : control.querySelector("input, select");
  field?.setAttribute("aria-label", label);
  return el("div", { className: "cabinet-pref" }, [
    el("span", { className: "cabinet-pref__label" }, [label]),
    el("div", { className: "cabinet-pref__control" }, [control]),
  ]);
}

function cabinetCatalogKeyGroup(me: MeOut): HTMLElement {
  const status = el("p", { className: "cabinet-key__status" }, [
    me.catalog_key_set ? `Задан · ${me.catalog_key_hint || "…"}` : "Не задан",
  ]);
  const input = el("input", {
    type: "password",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "Ключ аккаунта в каталоге",
  }) as HTMLInputElement;
  const save = el("button", { type: "button", className: "btn btn--sm btn--primary" }, ["Сохранить"]);
  const clear = el("button", { type: "button", className: "btn btn--sm" }, ["Очистить"]);
  const apply = async (api_key: string) => {
    save.setAttribute("disabled", "");
    clear.setAttribute("disabled", "");
    try {
      const saved = await fetchJson<{ catalog_key_set: boolean; catalog_key_hint: string }>(
        "/auth/me/catalog-key",
        { method: "PUT", body: JSON.stringify({ api_key }) },
      );
      if (currentMe) {
        currentMe.catalog_key_set = saved.catalog_key_set;
        currentMe.catalog_key_hint = saved.catalog_key_hint;
      }
      status.textContent = saved.catalog_key_set
        ? `Задан · ${saved.catalog_key_hint}`
        : "Не задан";
      input.value = "";
      showToast(saved.catalog_key_set ? "Ключ каталога сохранён" : "Ключ каталога очищен");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Не удалось сохранить ключ", true);
    } finally {
      save.removeAttribute("disabled");
      clear.removeAttribute("disabled");
    }
  };
  save.addEventListener("click", () => void apply(input.value.trim()));
  clear.addEventListener("click", () => void apply(""));
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") void apply(input.value.trim());
  });
  const control = el("div", { className: "cabinet-key" }, [
    el("div", { className: "cabinet-key__row" }, [input, save, clear]),
    status,
  ]);
  return cabinetPrefGroup("", null, [
    cabinetPrefRow("Ключ", control),
  ]);
}

function cabinetPrefGroup(title: string, hint: string | null, rows: HTMLElement[]): HTMLElement {
  const box = el("section", { className: "cabinet-pref-group" });
  if (title) box.append(el("h3", { className: "cabinet-pref-group__title" }, [title]));
  if (hint) box.append(el("p", { className: "cabinet-pref-group__hint" }, [hint]));
  box.append(el("div", { className: "cabinet-pref-list" }, rows));
  return box;
}

function cabinetFact(value: string, label: string): HTMLElement {
  return el("div", { className: "cabinet-fact" }, [
    el("div", { className: "cabinet-fact__value" }, [value]),
    el("div", { className: "cabinet-fact__label" }, [label]),
  ]);
}

function cabinetPreview(): HTMLElement {
  const examples: [string, string, number][] = [
    ["Northern Lights", "a1", 23.6], ["The Long Road", "b3", 13.9], ["Beyond the Bay", "c1", 8.2],
  ];
  return el("div", { className: "cabinet-preview", "data-preset": currentViewPreset() },
    examples.map(([name, engine, size]) => el("div", { className: "cabinet-example" }, [
      el("span", {}, [name]),
      el("span", { className: "cabinet-sub" }, [engine + " · " + size + " GB"]),
      el("span", { className: "cabinet-meter" }, ["100%"]),
    ])));
}

function mountCabinetShell(root: HTMLElement): void {
  const me = currentMe;
  if (!me) return;
  const header = el("header", { className: "settings-header cabinet-top" }, [
    navLink("К списку раздач", () => setHashList()),
  ]);
  const identity = () => el("div", { className: "cabinet-who" }, [
    avatarNode(me.avatar ?? "", me.name, 44),
    el("div", {}, [
      el("div", { className: "cabinet-who__name" }, [me.name]),
      el("div", { className: "cabinet-sub" }, [ROLE_SHORT[me.role]]),
    ]),
  ]);
  const action = (text: string, run: () => void, danger = false) => {
    const btn = el("button", { type: "button", className: danger ? "btn btn--danger" : "btn" }, [text]);
    btn.addEventListener("click", run);
    return btn;
  };
  const profile = cabinetPrefGroup("", null, [
    cabinetPrefRow("Учётная запись", action("Сменить аккаунт", () => showLoginDialog())),
    cabinetPrefRow("Текущий сеанс", action("Выйти", () => void doLogout(), true)),
  ]);
  const profileWho = el("div", { className: "cabinet-identity" }, [identity()]);
  if (me.source === "session") profileWho.append(action("Сменить аватар", () => openAvatarPicker()));
  const preview = cabinetPreview();
  const prefsBody = el("div", { className: "cabinet-prefs" });
  const listPrefs = el("div", { className: "cabinet-prefs" });
  const openLabelSelect = el("select", { className: "select" }) as HTMLSelectElement;
  openLabelSelect.append(el("option", { value: "" }, ["Все метки"]));
  const openEngineSelect = el("select", { className: "select" }) as HTMLSelectElement;
  openEngineSelect.append(el("option", { value: "" }, ["Все движки"]));
  openLabelSelect.disabled = openEngineSelect.disabled = true;
  const rememberOpen = (): void => {
    lsSet("ui.openLabel", openLabelSelect.value);
    lsSet("ui.openEngine", openEngineSelect.value);
    applyOpenListPrefs();
  };
  openLabelSelect.addEventListener("change", rememberOpen);
  openEngineSelect.addEventListener("change", rememberOpen);
  void (async () => {
    try {
      const labels = await fetchJson<string[]>("/labels");
      for (const lb of labels) openLabelSelect.append(el("option", { value: lb }, [lb]));
    } catch {
      /* список меток необязателен */
    }
    const savedLabel = getOpenLabel();
    if (savedLabel && ![...openLabelSelect.options].some((o) => o.value === savedLabel)) {
      openLabelSelect.append(el("option", { value: savedLabel }, [savedLabel]));
    }
    openLabelSelect.value = savedLabel;
    try {
      const engines = await fetchJson<EngineOut[]>("/engines");
      engines.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
      for (const e of engines) openEngineSelect.append(el("option", { value: e.id }, [e.id]));
    } catch {
      /* список движков необязателен */
    }
    const savedEngine = getOpenEngine();
    if (savedEngine && ![...openEngineSelect.options].some((o) => o.value === savedEngine)) {
      openEngineSelect.append(el("option", { value: savedEngine }, [savedEngine]));
    }
    openEngineSelect.value = savedEngine;
    openLabelSelect.disabled = openEngineSelect.disabled = false;
  })();
  const labelCombo = createLabelCombo({ storageKey: "ui.addLabel" });
  void labelCombo.refresh();
  prefsBody.append(
    cabinetPrefGroup("", null, [
      cabinetPrefRow(
        "Тема",
        cabinetSeg(
          [
            { id: "auto", label: "Как в системе" },
            { id: "light", label: "Светлая" },
            { id: "dark", label: "Тёмная" },
          ],
          getThemeMode(),
          (id) => applyTheme(id),
        ),
      ),
      cabinetPrefRow(
        "Список раздач",
        cabinetSeg(
          [
            { id: "grid", label: "Плитка" },
            { id: "list", label: "Карточки" },
            { id: "mini", label: "Мини таблица" },
            { id: "table", label: "Таблица" },
          ],
          currentViewPreset(),
          (id) => {
            applyViewPreset(id);
            preview.dataset.preset = id;
          },
        ),
      ),
      cabinetPrefRow(
        "Строк на странице",
        cabinetSeg(
          PAGE_SIZES.map((n) => ({ id: String(n), label: String(n) })),
          String(listPageSize),
          (id) => {
            listPageSize = parseInt(id, 10) || 50;
            lsSet("ui.pageSize", String(listPageSize));
            listPage = 0;
          },
        ),
      ),
      cabinetPrefRow(
        "Период графиков",
        cabinetSeg(
          HISTORY_PERIODS.map((p) => ({ id: p.id, label: p.label })),
          getHistoryPeriod(),
          (id) => setHistoryPeriod(id),
        ),
      ),
    ]),
    el("h3", { className: "cabinet-pref-group__title" }, ["Пример отображения"]),
    preview,
  );
  listPrefs.append(
    cabinetPrefGroup("При открытии списка", "К этим фильтрам возвращает кнопка «Сбросить всё».", [
      cabinetPrefRow("Метка", openLabelSelect), cabinetPrefRow("Движок", openEngineSelect),
    ]),
    cabinetPrefGroup("При добавлении раздачи", null, [
      cabinetPrefRow("Метка по умолчанию", labelCombo.control),
    ]),
  );

  const facts = el("section", { className: "panel" });
  const factsBody = el("div", { className: "panel__body cabinet-facts" });
  factsBody.append(
    cabinetFact(loginSourceLabel(me?.source), "Как вошли"),
    cabinetFact(fmtCabinetWhen(me?.last_login_at), "Последний вход"),
    cabinetFact(me.source === "session" ? fmtCabinetWhen(me.expires_at) : "—", "Сеанс действует до"),
  );
  facts.append(factsBody);
  if (me.source === "session") {
    factsBody.after(cabinetPrefRow("Пароль", action("Сменить пароль", () => openPasswordDialog({ kind: "self" }))));
  }

  const sessions = el("section", { className: "panel" });
  sessions.append(el("div", { className: "panel__head" }, ["Сессии"]));
  const sessionsBody = el("div", { className: "panel__body cabinet-sessions" });
  const sessionsHint = el("p", { className: "field__hint" }, ["Загрузка…"]);
  const sessionsList = el("div", { className: "keys-list" });
  const revokeOthers = el(
    "button",
    { type: "button", className: "btn btn--sm btn--danger" },
    ["Завершить остальные сеансы"],
  ) as HTMLButtonElement;
  revokeOthers.hidden = true;
  sessionsBody.append(sessionsHint, sessionsList, revokeOthers);
  sessions.append(sessionsBody);
  if (me?.source !== "session") {
    sessions.hidden = true;
  }

  const paintSessions = (rows: SessionOut[]) => {
    sessionsHint.textContent = rows.length
      ? "Чтобы завершить текущий сеанс, выберите «Выйти» в профиле."
      : "Других сессий нет.";
    sessionsList.replaceChildren();
    for (const row of rows) {
      const title = row.current ? "Этот браузер" : `Сессия №${row.id}`;
      const sub = [
        row.last_used_at ? `активность ${fmtCabinetWhen(row.last_used_at)}` : "ещё не использовалась",
        `до ${fmtCabinetWhen(row.expires_at)}`,
      ].join(" · ");
      const meta = el("div", { className: "key-row__meta" }, [
        el("span", { className: "key-row__name" }, [title]),
        el("span", { className: "key-row__sub" }, [sub]),
      ]);
      const item = el("div", { className: `key-row${row.current ? " key-row--current" : ""}` }, [meta]);
      if (row.current) {
        item.append(el("span", { className: "field__hint" }, ["текущая"]));
      } else {
        const btn = el("button", { type: "button", className: "btn btn--sm btn--danger" }, ["Выйти"]);
        btn.addEventListener("click", () => void revokeSession(row.id));
        item.append(btn);
      }
      sessionsList.append(item);
    }
    revokeOthers.hidden = rows.filter((r) => !r.current).length === 0;
  };

  const loadSessions = async () => {
    if (me?.source !== "session") return;
    try {
      paintSessions(await fetchJson<SessionOut[]>("/auth/me/sessions"));
    } catch (e) {
      sessionsHint.textContent = e instanceof Error ? e.message : String(e);
    }
  };

  const revokeSession = async (id: number) => {
    try {
      await fetchJson(`/auth/me/sessions/${id}`, { method: "DELETE" });
      showToast("Сессия погашена");
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  };

  revokeOthers.addEventListener("click", async () => {
    revokeOthers.disabled = true;
    try {
      await fetchJson("/auth/me/sessions/revoke-others", { method: "POST", body: "{}" });
      showToast("Остальные сессии погашены");
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      revokeOthers.disabled = false;
    }
  });

  const nav = el("nav", { className: "cabinet-nav", "aria-label": "Разделы кабинета" });
  const content = el("div", { className: "cabinet-content" });
  const sections: { button: HTMLButtonElement; page: HTMLElement }[] = [];
  const show = (index: number) => {
    closeActiveCselect?.();
    sections.forEach(({ button, page }, i) => {
      page.hidden = i !== index;
      if (i === index) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    refreshSmoothScroll();
  };
  const add = (symbol: string, title: string, hint: string, ...blocks: HTMLElement[]) => {
    const index = sections.length;
    const id = "cabinet-section-" + index;
    const button = el("button", { type: "button", "aria-controls": id }, [icon(symbol), title]);
    const page = el("section", { id, "aria-label": title }, [
      el("h2", {}, [title]), el("p", { className: "cabinet-sub" }, [hint]), ...blocks,
    ]);
    button.addEventListener("click", () => show(index));
    sections.push({ button, page });
    nav.append(button);
    content.append(page);
  };
  add("table", "Интерфейс", "Эти настройки сохраняются в текущем браузере.", prefsBody);
  add("list", "Список раздач", "Выберите фильтры и метку по умолчанию для этого браузера.", listPrefs);
  add("user", "Профиль", ROLE_LABEL[me.role], profileWho, profile);
  add("key", "Безопасность", "Данные входа в учётную запись.", facts, sessions);
  if (me.source === "session") {
    add("folder", "Каталог RuDub", "Личный ключ для публикации созданных вами торрентов.", cabinetCatalogKeyGroup(me));
  }
  add("clock", "История действий", "Последние 20 действий вашей учётной записи.", mountAuditPanel("personal"));
  root.append(header, el("h1", { className: "cabinet-title" }, ["Кабинет"]),
    el("div", { className: "cabinet-layout" }, [el("aside", {}, [identity(), nav]), content]));
  show(0);
  void loadSessions();
}

function mountSettingsShell(root: HTMLElement): void {
  const accessTools = el("div", { className: "access-tools" });
  const back = navLink("← Назад к списку", () => setHashList());

  const header = el("header", { className: "settings-header" }, [back, profileControl()]);
  const resources = el("section", { className: "panel settings-resources", hidden: "hidden" }, [
    el("div", { className: "panel__head" }, ["Ресурсы"]),
  ]);
  const enginePanel = el("section", { className: "panel", hidden: "hidden" });
  const tabIcons: Record<SettingsTab, keyof typeof ICON_PATHS> = {
    info: "grid", users: "user", limits: "filter", maint: "settings", logs: "clock",
  };
  const statsHost = el("div", { id: "settings-session-host" });

  const batch = canWrite() ? mountBatchLimits() : null;

  const tabDefs: { id: SettingsTab; label: string; visible: boolean; panels: () => HTMLElement[] }[] = [
    {
      id: "info",
      label: "Информация",
      visible: true,
      panels: () => [
        el("div", { className: "settings-overview" }, [statsHost, mountSystemPanel(resources)]),
        mountHealthPanel(enginePanel),
        enginePanel,
        mountAlertsPanel(),
        resources,
      ],
    },
    {
      id: "users",
      label: "Пользователи",
      visible: isAdmin(),
      panels: () => [mountAccessInspector(accessTools)],
    },
    {
      id: "limits",
      label: "Лимиты",
      visible: canWrite(),
      panels: () => batch ? [mountLimitSections(batch.root)] : [],
    },
    {
      id: "maint",
      label: "Обслуживание",
      visible: isAdmin(),
      panels: () => [
        mountOperations(),
        mountBackupsPanel(),
      ],
    },
    {
      id: "logs",
      label: "Логи",
      visible: isAdmin(),
      panels: () => [mountAuditPanel("admin")],
    },
  ];

  const visibleTabs = tabDefs.filter((t) => t.visible);
  if (!visibleTabs.some((t) => t.id === activeSettingsTab)) {
    activeSettingsTab = visibleTabs[0]?.id ?? "info";
  }

  const tabBar = el("div", { className: "settings-tabs", role: "tablist" });
  const panes: Partial<Record<SettingsTab, HTMLElement>> = {};
  const buttons: Partial<Record<SettingsTab, HTMLButtonElement>> = {};

  const selectTab = (id: SettingsTab) => {
    activeSettingsTab = id;
    accessTools.hidden = id !== "users";
    try {
      localStorage.setItem(SETTINGS_TAB_KEY, id);
    } catch {
      /* ignore */
    }
    for (const t of visibleTabs) {
      const on = t.id === id;
      const pane = panes[t.id];
      const btn = buttons[t.id];
      if (pane) pane.hidden = !on;
      if (on && t.id === "maint" && pane) {
        const selected = pane.querySelector<HTMLElement>(".ops-timeline [aria-pressed=true]");
        if (selected) revealBackupDay(selected);
      }
      if (btn) {
        btn.classList.toggle("is-active", on);
        btn.setAttribute("aria-selected", on ? "true" : "false");
      }
    }
  };

  const paneWrap = el("div", { className: "settings-panes" });
  for (const t of visibleTabs) {
    const btn = el("button", { type: "button", className: "settings-tab", role: "tab" }, [icon(tabIcons[t.id]), t.label]) as HTMLButtonElement;
    btn.addEventListener("click", () => selectTab(t.id));
    buttons[t.id] = btn;
    tabBar.append(btn);
    const pane = el("div", { className: t.id === "info" ? "settings-pane info-pane" : "settings-pane" }, t.panels());
    panes[t.id] = pane;
    paneWrap.append(pane);
  }

  root.append(header, el("div", { className: "settings-title-row" }, [
    el("h1", { className: "cabinet-title" }, ["Настройки"]), accessTools,
  ]),
    el("div", { className: "settings-layout" }, [tabBar, paneWrap]));
  selectTab(activeSettingsTab);

  const chart = el("div", { className: "upload-chart", role: "group", "aria-label": "История отдачи", title: "Отдача за последние 15 минут наблюдения в этой вкладке" });
  let current: SessionStats | null = null;
  let lastFrame = 0;
  const paint = () => {
    if (current) batch?.updateSpace(current);
    const bar = mountSessionBar(current && { ...current, total_size: lastTotalContentSize ?? current.total_size });
    const fields = ".stat-chip__value, .stat-chip__label";
    const old = statsHost.querySelectorAll(fields);
    const next = bar.querySelectorAll(fields);
    // Сохраняем кнопки, фокус и обработчики при смене значений.
    if (!old.length || old.length !== next.length) {
      if (current) bar.append(chart);
      statsHost.replaceChildren(bar);
    }
    else next.forEach((node, i) => {
      if (old[i].textContent !== node.textContent) old[i].textContent = node.textContent;
    });
  };
  networkStatsUnsub = wsSubscribe("stats", (msg) => {
    const stats = (msg.data as { stats?: SessionStats } | undefined)?.stats;
    if (!stats || !statsHost.isConnected) return;
    lastFrame = Date.now();
    sampleUpload(stats.upload_rate);
    paintUploadChart(chart);
    current = stats;
    paint();
  });
  const refreshStats = async () => {
    if (!statsHost.isConnected) return;
    if (!document.hidden && activeSettingsTab === "limits") void batch?.sync();
    if (!document.hidden && activeSettingsTab === "info" && Date.now() - lastFrame >= 5000) {
      const before = current;
      const snapshot = await loadSessionStats();
      if (!statsHost.isConnected) return;
      if (current === before) {
        if (snapshot) sampleUpload(snapshot.upload_rate);
        paintUploadChart(chart);
        current = snapshot ?? current;
        paint();
      }
    }
    networkPollTimer = setTimeout(() => void refreshStats(), 3000);
  };
  const refreshCatalog = async () => {
    if (!statsHost.isConnected) return;
    if (!document.hidden && activeSettingsTab === "info") {
      const facets = await fetchJson<CatalogFacets>("/torrents/facets", { cache: "no-store" }).catch(() => null);
      if (!statsHost.isConnected) return;
      rememberCatalog(facets);
      if (current) paint();
    }
    settingsCatalogTimer = setTimeout(() => void refreshCatalog(), 20000);
  };
  void refreshStats();
  void refreshCatalog();
}

/** Фон экрана списка: пятна и сетка точек (вся анимация — в CSS). Создаётся один раз. */
function ensurePageMesh(): void {
  if (document.querySelector(".page-mesh")) return;
  const mesh = el("div", { className: "page-mesh", "aria-hidden": "true" });
  for (let i = 0; i < 4; i++) mesh.append(document.createElement("i"));
  const dots = el("div", { className: "page-mesh-dots", "aria-hidden": "true" });
  document.body.prepend(mesh, dots);
}

function render(): void {
  refreshListFacets = null;
  releaseSearchOverlay();
  clearViewPolls();
  const root = document.getElementById("app");
  if (!root) return;
  root.replaceChildren();
  // Широкая раскладка — только для табличного вида списка; на других экранах сбрасываем.
  document.body.classList.remove("layout-wide");
  const route = parseRoute();
  ensurePageMesh();
  document.body.classList.add("page-mesh-on");
  // Для стилей, общих только экранам настроек и кабинета.
  document.body.dataset.view = route.view;
  if (route.view === "list") mountListShell(root);
  else if (route.view === "settings") mountSettingsShell(root);
  else if (route.view === "cabinet") mountCabinetShell(root);
  else if (route.view === "network") mountNetworkShell(root);
  else if (route.view === "farm") mountFarmShell(root);
  else mountDetailShell(root, route.id);
  root.append(appFooter());
  refreshSmoothScroll();
}

/** Плавающая кнопка «наверх» — появляется справа внизу после прокрутки. Создаётся один раз. */
function mountScrollTopButton(): void {
  const btn = el(
    "button",
    { type: "button", className: "scrolltop", title: "Наверх", "aria-label": "Наверх" },
    [icon("arrow-up")],
  ) as HTMLButtonElement;
  btn.addEventListener("click", () => scrollToTop());
  const toggle = () => btn.classList.toggle("scrolltop--visible", window.scrollY > 400);
  window.addEventListener("scroll", toggle, { passive: true });
  toggle();
  document.body.append(btn);
}

async function bootstrap(): Promise<void> {
  await loadMe();
  if (!currentRole) {
    showLoginDialog();
    return;
  }
  // Фича-флаг загрузки: до render, чтобы пункт меню появился сразу.
  await loadUploadFeatures({
    apiHeaders,
    fetchJson,
    showToast,
    canWrite,
    el: el as FileUploadDeps["el"],
    icon: icon as FileUploadDeps["icon"],
    field,
    browseCreator: async () => [],
    listEngines: async () => [],
    openCreateTorrent: () => undefined,
  }).catch(() => undefined);
  render();
}

document.title = "RelaySeed";
applyTheme(getThemeMode());
startSmoothScroll();
mountScrollTopButton();
initCustomSelects();
// Кнопки «назад/вперёд» браузера (History API) → перерисовка.
window.addEventListener("popstate", () => render());
// Внутренняя навигация шлёт это событие вручную после pushState (см. pushPath).
window.addEventListener("hashchange", () => render());
/* Телефон: любое всплывающее меню/поповер целиком в пределах экрана.
   Сдвиг — свойством `translate` (не мешает анимациям через transform). Десктоп не трогаем. */
const POPOVER_SEL =
  ".filter-popover, .tb-menu__list, .pf-menu, .torrent-card__more-menu, .cselect-panel, .tray-menu, .detail-title-pop";
function clampPopoversToViewport(): void {
  const vw = document.documentElement.clientWidth;
  for (const p of document.querySelectorAll<HTMLElement>(POPOVER_SEL)) {
    if (p.dataset.vpShift) {
      p.style.translate = "";
      delete p.dataset.vpShift;
    }
    if (window.innerWidth > 640) continue;
    const r = p.getBoundingClientRect();
    if (!r.width) continue;
    const pad = 8;
    let dx = 0;
    if (r.left < pad) dx = pad - r.left;
    else if (r.right > vw - pad) dx = Math.max(pad - r.left, vw - pad - r.right);
    if (Math.abs(dx) >= 1) {
      p.style.translate = `${Math.round(dx)}px 0`;
      p.dataset.vpShift = "1";
    }
  }
}
{
  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      clampPopoversToViewport();
    });
  };
  new MutationObserver(schedule).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["hidden", "class", "open", "aria-expanded"],
  });
  window.addEventListener("resize", schedule);
}

// Клавиатурная навигация (Tab/стрелки) — показываем кольца фокуса; мышь/тап — прячем.
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Tab" || e.key.startsWith("Arrow")) document.documentElement.classList.add("kbd-nav");
  },
  true,
);
document.addEventListener("pointerdown", () => document.documentElement.classList.remove("kbd-nav"), true);

void bootstrap();
