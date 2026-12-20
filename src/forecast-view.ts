/** Map/search-driven live forecast comparison view. */

import L from "leaflet";
import { type ChoiceMenu, initSegmentMenu } from "./choice-menu";
import { closeDatePicker, openDatePicker } from "./datepicker";
import { autoFold, refold } from "./fold";
import {
  DEFAULT_FORECAST_METRICS,
  FORECAST_HISTORY_HOURS,
  FORECAST_REFRESH_INTERVAL_MS,
  type ForecastCompareStyle,
  type ForecastMetric,
  type ForecastModel,
  type ForecastPoint,
  type ForecastPresentation,
  type ForecastProviderAdapter,
  type ForecastSpeedUnit,
  forecastWindow,
  type HourlyForecast,
  type LocationResult,
  mergeForecastHistory,
  recommendForecastModels,
  sliceForecastWindow,
  toggleModelGroupSelection,
} from "./forecast";
import {
  chartWidthForHours,
  compassFrom,
  convertWindSpeed,
  drawForecastComparison,
  drawForecastRow,
  FORECAST_AXIS_HEADER,
  FORECAST_PLOT_LEFT,
  type ForecastChartLane,
  type ForecastChartOptions,
  type ForecastComparisonDetails,
  forecastChartHeight,
  forecastComparisonDetails,
  forecastComparisonHeight,
  forecastLaneAtY,
  forecastLaneReadouts,
  forecastModelColor,
  hasForecastValueAt,
  hourTimeAtX,
  sharedForecastScales,
  sharedForecastTimeline,
  speedUnitLabel,
  windTravelDeg,
} from "./forecast-chart";
import { WeatherFx, type WeatherSnapshot } from "./forecast-fx";
import type { ForecastStore } from "./forecast-store";
import { icon } from "./icons";
import { createInteractiveMap, createLocationPointIcon } from "./map-core";
import { type RoutePoint, sameRoutePoint, validRouteDay } from "./router";
import { browserZone, loadTz, zonedMidnight, zoneForPoint } from "./tz";

export interface ForecastViewDeps {
  provider: ForecastProviderAdapter;
  ensureStore: () => Promise<ForecastStore>;
  toast: (message: string, error?: boolean) => void;
  esc: (value: string) => string;
  onPointChange?: (point: RoutePoint) => void;
}

let deps: ForecastViewDeps;
let store: ForecastStore | null = null;
let map: L.Map | null = null;
let marker: L.Marker | null = null;
let point: ForecastPoint | null = null;
let days: 1 | 3 | 7 | 10 | 15 = 3;
/** A past day (`YYYY-MM-DD`, the point's calendar) whose archived runs replace "now";
 *  null is live. Session state carried in the URL (`&at=`), never saved in prefs. */
let atDay: string | null = null;
let selectedModels: string[] | null = null;
let hiddenCompareModels = new Set<string>();
let compareStyle: ForecastCompareStyle = "consensus";
let speedUnit: ForecastSpeedUnit = "kmh";
let presentation: ForecastPresentation = "compare";
let tableMetric: ForecastMetric = "windSpeed";
let compareDetailHeightPx: number | null = null;
let metrics: ForecastMetric[] = [...DEFAULT_FORECAST_METRICS];
const forecasts = new Map<string, HourlyForecast>();
const displayForecastCache = new Map<
  string,
  {
    source: HourlyForecast;
    startMs: number;
    endMs: number;
    value: HourlyForecast;
  }
>();
let loading = false;
let locating = false;
let status = "Pick a point or search for a place.";
let selectedTime: number | null = null;
let selectedTableModel: string | null = null;
let focusedLane: ForecastChartLane | null = null;
let selectionSource: "hover" | "touch" | "keyboard" | null = null;
let zone = browserZone();
let mounted = false;
let ready = false;
let mountToken = 0;
let selectionToken = 0;
let routePoint: RoutePoint | null = null;
let wired = false;
let rangeMenu: ChoiceMenu | undefined;
let presentationMenu: ChoiceMenu | undefined;
let loadToken = 0;
let locateToken = 0;
let loadAbort: AbortController | null = null;
let searchAbort: AbortController | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let forecastAgeTimer: ReturnType<typeof setInterval> | null = null;
let forecastRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let forecastNowTimer: ReturnType<typeof setTimeout> | null = null;
let searchResults: LocationResult[] = [];
let searchOpen = false;
let locationPickerOpen = false;
let searching = false;
let renameMode: "new" | "existing" | null = null;
let hoveredCompareModel: string | null = null;
let compareTrackClickTimer: ReturnType<typeof setTimeout> | null = null;
/** Map hidden behind a one-line location strip (persisted): the charts get the room. */
let mapCollapsed = readMapCollapsed();
/** Hover-synced weather on the map: the effects overlay + a corner readout pill. */
const fx = new WeatherFx();
const MAP_COLLAPSED_KEY = "gpx_toolkit.forecast_map_collapsed";
/** Width of the map pane in the side-by-side layout (px), persisted. */
const SPLIT_KEY = "gpx_toolkit.forecast_split";
const SPLIT_MIN = 320;
const SPLIT_STEP = 24;
/** The chart pane never drops below this, whatever the saved split says. */
const CHART_PANE_MIN = 640;
/** The model legend's list unfolded (persisted once toggled). Until then it follows
 *  the width: open on a desktop, folded on a phone where it would push the chart down. */
const MODELS_OPEN_KEY = "gpx_toolkit.forecast_models_open";

function readModelsOpen(): boolean {
  try {
    const saved = localStorage.getItem(MODELS_OPEN_KEY);
    if (saved != null) return saved === "1";
  } catch {
    /* storage blocked: fall back to the width default */
  }
  return !window.matchMedia?.("(max-width: 560px)").matches;
}

function readMapCollapsed(): boolean {
  try {
    return localStorage.getItem("gpx_toolkit.forecast_map_collapsed") === "1";
  } catch {
    return false;
  }
}
let resizeObserver: ResizeObserver | null = null;
let rowObserver: IntersectionObserver | null = null;
let renderedPresentation: ForecastPresentation | null = null;
let touchChartGesture: {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
} | null = null;
let detailResize: {
  pointerId: number;
  startY: number;
  startHeight: number;
  originalHeight: number | null;
  handle: HTMLElement;
} | null = null;

const TOUCH_TAP_SLOP = 8;
const DETAIL_MIN_HEIGHT = 180;
const DETAIL_MAX_VIEWPORT_SHARE = 0.85;
const FORECAST_AGE_UPDATE_MS = 60_000;
const FORECAST_RETRY_INTERVAL_MS = 5 * 60_000;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

function canHover(): boolean {
  return window.matchMedia?.("(hover: hover) and (pointer: fine)").matches ?? false;
}

function clearChartSelection(): void {
  selectedTime = null;
  selectedTableModel = null;
  focusedLane = null;
  selectionSource = null;
  touchChartGesture = null;
}

function formatCoord(value: number): string {
  return value.toFixed(4);
}

function rawPoint(lat: number, lon: number, label?: string): ForecastPoint {
  return { lat, lon, label: label || `${formatCoord(lat)}, ${formatCoord(lon)}` };
}

export function initForecastView(d: ForecastViewDeps): void {
  deps = d;
  if (wired) return;
  wired = true;
  const range = $("forecastRange");
  const views = $("forecastPresentation");
  if (range) rangeMenu = initSegmentMenu(range);
  if (views) presentationMenu = initSegmentMenu(views);
  // Fold labels first, then Range, then Presentation (style.css .fc-option-row).
  autoFold(document.querySelector<HTMLElement>(".fc-option-row"), 5);
  const root = $("forecastView");
  root?.addEventListener("click", onClick);
  root?.addEventListener("change", onChange);
  const settingsModal = $("forecastSettingsModal");
  settingsModal?.addEventListener("click", (event) => {
    if (event.target === settingsModal) setForecastSettingsOpen(false);
  });
  settingsModal?.addEventListener("keydown", onForecastSettingsKeydown);
  $("forecastSearch")?.addEventListener("input", onSearchInput);
  $("forecastSearch")?.addEventListener("keydown", onSearchKeydown);
  $("forecastSearch")?.addEventListener("focus", () => {
    searchOpen = true;
    renderSearchResults();
  });
  $("forecastSearchResults")?.addEventListener("keydown", onSearchResultsKeydown);
  $("forecastRenameForm")?.addEventListener("submit", onRenameSubmit);
  $("forecastRenameInput")?.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelRename();
    }
  });
  $("forecastCompareLegend")?.addEventListener("pointerover", onCompareLegendOver);
  $("forecastCompareLegend")?.addEventListener("pointerout", onCompareLegendOut);
  $("forecastCompareLegend")?.addEventListener("dblclick", onCompareLegendDoubleClick);
  document.addEventListener("pointerdown", (event) => {
    if ((event.target as HTMLElement).closest(".fc-controls, .fc-map-search")) return;
    if (!locationPickerOpen) return;
    locationPickerOpen = false;
    searchOpen = false;
    renderToolbar();
    renderSearchResults();
  });
  initSplitter();
  $("forecastCharts")?.addEventListener("pointermove", onChartPointerMove);
  $("forecastCharts")?.addEventListener("pointerdown", onChartPointerDown);
  $("forecastCharts")?.addEventListener("pointerup", onChartPointerUp);
  $("forecastCharts")?.addEventListener("pointercancel", cancelTouchChartGesture);
  $("forecastCharts")?.addEventListener("pointerleave", () => {
    if (selectionSource !== "hover") return;
    selectedTime = null;
    focusedLane = null;
    selectionSource = null;
    redrawCharts();
    renderReadout();
  });
  $("forecastCharts")?.addEventListener("keydown", onChartKeydown);
  $("forecastCharts")?.addEventListener("scroll", updateAxisDays, { passive: true });
  const detailSheet = $("forecastCompareDetail");
  detailSheet?.addEventListener("pointerdown", onDetailResizeStart);
  detailSheet?.addEventListener("pointermove", onDetailResizeMove);
  detailSheet?.addEventListener("pointerup", onDetailResizeEnd);
  detailSheet?.addEventListener("pointercancel", onDetailResizeEnd);
  detailSheet?.addEventListener("lostpointercapture", onDetailResizeEnd);
  detailSheet?.addEventListener("keydown", onDetailResizeKeydown);
  window.addEventListener("resize", applyDetailHeight);
  window.addEventListener("resize", clampSplit);
  window.visualViewport?.addEventListener("resize", applyDetailHeight);
  window.addEventListener("focus", () => {
    if (!mounted) return;
    scheduleForecastNowMarker();
    void refreshForecast(false);
  });
  window.addEventListener("online", () => {
    if (mounted) void refreshForecast(false);
  });
  resizeObserver = new ResizeObserver(() => {
    if (mounted) renderCharts();
  });
  const charts = $("forecastCharts");
  if (charts) resizeObserver.observe(charts);
}

export async function mountForecastView(): Promise<void> {
  applyMapCollapsed();
  if (!deps) return;
  if (mounted) {
    if (ready) {
      ensureMap();
      renderAll();
    }
    return;
  }
  mounted = true;
  const token = ++mountToken;
  store = await deps.ensureStore();
  if (!mounted || token !== mountToken) return;
  const prefs = store.prefs();
  days = prefs.days;
  selectedModels = prefs.selectedModels;
  hiddenCompareModels = new Set(prefs.hiddenCompareModels);
  compareStyle = prefs.compareStyle;
  speedUnit = prefs.speedUnit;
  presentation = prefs.presentation;
  tableMetric = prefs.tableMetric;
  compareDetailHeightPx = prefs.compareDetailHeightPx;
  metrics = prefs.metrics;
  await loadTz();
  if (!mounted || token !== mountToken) return;
  point = routePoint ? pointForRoute(routePoint) : (point ?? prefs.lastPoint);
  ready = true;
  startForecastAgeTimer();
  ensureMap();
  if (point) {
    zone = zoneForPoint(point.lat, point.lon) || browserZone();
    placeMarker(point, true);
    deps.onPointChange?.(point);
    if (routePoint && !sameRoutePoint(prefs.lastPoint, point)) {
      void store.setPrefs({ lastPoint: point });
    }
    await refreshForecast(false);
  } else {
    renderAll();
  }
}

export function leaveForecastView(): void {
  fx.set(null);
  rangeMenu?.close();
  presentationMenu?.close();
  closeDatePicker();
  mounted = false;
  ready = false;
  stopForecastTimers();
  mountToken += 1;
  selectionToken += 1;
  loadToken += 1;
  setForecastSettingsOpen(false, false);
  locateToken += 1;
  locating = false;
  locationPickerOpen = false;
  searchOpen = false;
  searching = false;
  searchAbort?.abort();
  loadAbort?.abort();
  loading = false;
  clearChartSelection();
  hoveredCompareModel = null;
  if (compareTrackClickTimer) clearTimeout(compareTrackClickTimer);
  compareTrackClickTimer = null;
  if (searchTimer) clearTimeout(searchTimer);
}

function pointForRoute(next: RoutePoint): ForecastPoint {
  const prefs = store?.prefs();
  const saved = [prefs?.lastPoint, ...(prefs?.favorites ?? []), ...(prefs?.recent ?? [])].find(
    (item) => item && sameRoutePoint(item, next),
  );
  return saved ?? rawPoint(next.lat, next.lon);
}

/** A route point wins over saved preferences, including while the store is loading. */
export function setForecastRoutePoint(next: RoutePoint | null): void {
  routePoint = next;
  if (!ready) return;
  const target = next ? pointForRoute(next) : store?.prefs().lastPoint;
  if (!target || sameRoutePoint(point, target)) {
    if (point) deps.onPointChange?.(point);
    return;
  }
  void choosePoint(target, true, false);
}

export function forecastPoint(): RoutePoint | null {
  return point;
}

/** The past day being shown (`YYYY-MM-DD`), or null when live. */
export function forecastAt(): string | null {
  return atDay;
}

/** A route's `&at=` wins like its point does; a malformed or future day means live. */
export function setForecastRouteAt(next: string | null): void {
  const day = next && validRouteDay(next) && next < todayInZone() ? next : null;
  if (!ready) {
    atDay = day;
    return;
  }
  setAtDay(day);
}

function setForecastSettingsOpen(open: boolean, restoreFocus = true): void {
  const modal = $("forecastSettingsModal");
  if (!modal) return;
  modal.classList.toggle("hidden", !open);
  $("forecastSettingsOpen")?.setAttribute("aria-expanded", String(open));
  if (open) $("forecastSettingsClose")?.focus();
  else if (restoreFocus) $("forecastSettingsOpen")?.focus();
}

function onForecastSettingsKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    setForecastSettingsOpen(false);
    return;
  }
  if (event.key !== "Tab") return;
  const modal = $("forecastSettingsModal");
  if (!modal) return;
  const focusable = [...modal.querySelectorAll<HTMLElement>("button, input, summary")].filter(
    (item) => !item.hasAttribute("disabled") && item.getClientRects().length > 0,
  );
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

export function resetForecastViewData(fullReset = false): void {
  clearForecastRefreshTimer();
  locateToken += 1;
  locating = false;
  forecasts.clear();
  displayForecastCache.clear();
  searchResults = [];
  locationPickerOpen = false;
  searchOpen = false;
  searching = false;
  if (fullReset) {
    routePoint = null;
    atDay = null;
    selectionToken += 1;
    loadToken += 1;
    loadAbort?.abort();
    point = null;
    renameMode = null;
    days = 3;
    selectedModels = null;
    hiddenCompareModels = new Set();
    compareStyle = "consensus";
    speedUnit = "kmh";
    presentation = "compare";
    tableMetric = "windSpeed";
    compareDetailHeightPx = null;
    metrics = [...DEFAULT_FORECAST_METRICS];
    clearChartSelection();
    marker?.remove();
    marker = null;
    map?.setView([52.2, 5.3], 7);
    status = "Pick a point or search for a place.";
  } else {
    status = "Forecast cache cleared. Refresh to download it again.";
  }
  renderAll();
}

function ensureMap(): void {
  const host = $("forecastMap");
  if (!host || map) {
    requestAnimationFrame(() => map?.invalidateSize());
    return;
  }
  map = createInteractiveMap(host);
  map.setView([52.2, 5.3], 7);
  fx.attach(host);
  map.on("click", (event: L.LeafletMouseEvent) => {
    void choosePoint(rawPoint(event.latlng.lat, event.latlng.lng), false, false);
  });
  requestAnimationFrame(() => map?.invalidateSize());
}

function placeMarker(next: ForecastPoint, fit: boolean): void {
  if (!map) return;
  const latlng = L.latLng(next.lat, next.lon);
  if (!marker) {
    marker = L.marker(latlng, {
      draggable: true,
      icon: createLocationPointIcon(),
      title: "Forecast location — drag to move",
    }).addTo(map);
    marker.on("dragend", () => {
      const pos = marker!.getLatLng();
      void choosePoint(rawPoint(pos.lat, pos.lng), false, false);
    });
  } else marker.setLatLng(latlng);
  if (fit) map.setView(latlng, Math.max(map.getZoom(), 10));
}

async function choosePoint(
  next: ForecastPoint,
  fit: boolean,
  addRecent: boolean,
): Promise<void> {
  const token = ++selectionToken;
  routePoint = next;
  loadToken += 1;
  loadAbort?.abort();
  clearForecastRefreshTimer();
  point = next;
  autoFillRounds = 0;
  renameMode = null;
  forecasts.clear();
  displayForecastCache.clear();
  clearChartSelection();
  searchResults = [];
  locationPickerOpen = false;
  searchOpen = false;
  searching = false;
  status = "Loading forecast…";
  const search = $("forecastSearch") as HTMLInputElement | null;
  if (search) search.value = "";
  zone = zoneForPoint(next.lat, next.lon) || browserZone();
  placeMarker(next, fit);
  deps.onPointChange?.(next);
  renderToolbar();
  renderSearchResults();
  if (!store) store = await deps.ensureStore();
  if (token !== selectionToken || !mounted) return;
  if (addRecent) await store.addRecent(next as LocationResult);
  else await store.setPrefs({ lastPoint: next });
  if (token !== selectionToken || !mounted) return;
  await refreshForecast(false);
}

function candidateIds(): string[] {
  return selectedModels ?? recommendedModelIds();
}

/** The auto set: the best models for the picked point (see recommendForecastModels),
 *  leaving out any that already came back empty here so a replacement moves up. */
function recommendedModelIds(): string[] {
  const at = point ?? { lat: 52.37, lon: 4.9 };
  const empty = new Set([...forecasts.values()].filter((f) => f.noData).map((f) => f.modelId));
  return recommendForecastModels(deps.provider.models, at, { exclude: empty });
}
/** Where the shown window starts its "day 0": the picked day's midnight in the point's
 *  zone, or null for live (anchored on the current hour). */
function anchorMs(): number | null {
  return atDay ? zonedMidnight(atDay, zone) : null;
}

function viewWindow(now = Date.now()): ReturnType<typeof forecastWindow> {
  return forecastWindow(anchorMs(), days, now);
}

/** The hour the table marks "current" and the keyboard starts from: the picked day's
 *  start in a past window, else the current hour. */
function markerHour(now = Date.now()): number {
  return viewWindow(now).markerMs;
}

/** A settled past window: final data, so no refresh, no age, no "stale". */
function viewSettled(): boolean {
  return viewWindow().settled;
}

/** Today in the point's calendar — the latest day the "When" picker offers. */
function todayInZone(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** "12 Oct 2024" (or "12 Oct" with `short`) for a `YYYY-MM-DD` day. */
function dayLabel(day: string, short = false): string {
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    ...(short ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

/** Switch between live and a past day: the other mode's data is a different window
 *  (and cache entry), so drop what is shown and load afresh. */
function setAtDay(next: string | null): void {
  if (next === atDay) return;
  atDay = next;
  loadToken += 1;
  loadAbort?.abort();
  clearForecastRefreshTimer();
  forecasts.clear();
  displayForecastCache.clear();
  autoFillRounds = 0;
  clearChartSelection();
  if (point) deps.onPointChange?.(point);
  if (!ready) return;
  status = point ? "Loading forecast…" : status;
  renderAll();
  void refreshForecast(false);
}

/** Rounds of "a model came back empty → fetch its replacement" per point (bounded). */
let autoFillRounds = 0;

function ageLabel(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function selectedForecastEntries(): HourlyForecast[] {
  return candidateIds().flatMap((id) => {
    const item = forecasts.get(id);
    return item && Number.isFinite(item.fetchedAt) ? [item] : [];
  });
}

function oldestSelectedForecastFetchedAt(): number | null {
  const entries = selectedForecastEntries();
  return entries.length ? Math.min(...entries.map((item) => item.fetchedAt)) : null;
}

function forecastIsStale(item: HourlyForecast, now = Date.now()): boolean {
  // A settled past window was stored as fresh for good.
  if (item.freshUntil >= Number.MAX_SAFE_INTEGER) return false;
  return (
    !Number.isFinite(item.fetchedAt) || item.fetchedAt + FORECAST_REFRESH_INTERVAL_MS <= now
  );
}

function clearForecastRefreshTimer(): void {
  if (forecastRefreshTimer) clearTimeout(forecastRefreshTimer);
  forecastRefreshTimer = null;
}

function scheduleForecastRefresh(): void {
  clearForecastRefreshTimer();
  if (!mounted || !point || viewSettled()) return;
  const fetchedAt = oldestSelectedForecastFetchedAt();
  if (fetchedAt == null) return;
  const delay = Math.max(0, fetchedAt + FORECAST_REFRESH_INTERVAL_MS - Date.now());
  forecastRefreshTimer = setTimeout(() => {
    forecastRefreshTimer = null;
    if (mounted) void refreshForecast(false);
  }, delay);
}

function scheduleForecastRetry(): void {
  clearForecastRefreshTimer();
  if (!mounted || !point || !navigator.onLine) return;
  forecastRefreshTimer = setTimeout(() => {
    forecastRefreshTimer = null;
    if (mounted) void refreshForecast(false);
  }, FORECAST_RETRY_INTERVAL_MS);
}

function startForecastAgeTimer(): void {
  if (forecastAgeTimer) clearInterval(forecastAgeTimer);
  forecastAgeTimer = setInterval(() => {
    if (mounted) renderFetchedAt();
  }, FORECAST_AGE_UPDATE_MS);
  scheduleForecastNowMarker();
}

function stopForecastTimers(): void {
  clearForecastRefreshTimer();
  if (forecastAgeTimer) clearInterval(forecastAgeTimer);
  forecastAgeTimer = null;
  if (forecastNowTimer) clearTimeout(forecastNowTimer);
  forecastNowTimer = null;
}

function cachedStatus(prefix = "Cached"): string {
  const shown = visibleForecasts();
  if (!shown.length) return `${prefix} · no usable cached forecast`;
  return `${prefix} · ${shown.length} model${shown.length === 1 ? "" : "s"}`;
}

async function refreshForecast(force: boolean): Promise<void> {
  if (!point || !store) return;
  clearForecastRefreshTimer();
  const token = ++loadToken;
  loadAbort?.abort();
  loadAbort = new AbortController();
  const now = Date.now();
  const hours = days * 24;
  const ids = candidateIds();
  if (!ids.length) {
    loading = false;
    status = "No forecast models selected.";
    renderAll();
    return;
  }
  const at = atDay ?? undefined;
  const window = viewWindow(now);
  const cached = await Promise.all(ids.map((id) => store!.getForecast(point!, id, at)));
  if (token !== loadToken || !mounted) return;
  const need: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const item = cached[i];
    if (item) forecasts.set(ids[i], item);
    // requestedHours records the attempted horizon as well as the returned tail.
    // Regional products legitimately end before a 10/15-day global comparison;
    // treating that honest short tail as a cache miss would re-request it on every visit.
    const covers = !!item && item.requestedHours >= hours;
    if (force || !item || forecastIsStale(item, now) || !covers) need.push(ids[i]);
  }
  renderAll();
  if (!need.length) {
    status = cachedStatus(at ? "Past runs" : "Up to date");
    renderToolbar();
    scheduleForecastRefresh();
    return;
  }
  if (!navigator.onLine) {
    status = cachedStatus("Offline");
    renderToolbar();
    return;
  }
  loading = true;
  const cachedCount = visibleForecasts().length;
  status = `Updating ${need.length} model${need.length === 1 ? "" : "s"}…${cachedCount ? ` · showing ${cachedCount} cached` : ""}`;
  renderToolbar();
  try {
    const result = await deps.provider.fetchForecast(
      point,
      need,
      hours,
      loadAbort.signal,
      at ? { startMs: window.startMs, endMs: window.endMs } : undefined,
    );
    if (token !== loadToken) return;
    for (const item of result.forecasts) {
      // A past window is the archive's own stitched series — nothing to merge.
      const merged = at
        ? item
        : mergeForecastHistory(item, forecasts.get(item.modelId), now, FORECAST_HISTORY_HOURS);
      forecasts.set(item.modelId, merged);
      await store.putForecast(merged, at);
    }
    // Auto mode: a model that came back empty for this point has dropped out of the
    // recommended set and a replacement moved in — fetch it (at most twice).
    if (selectedModels === null && autoFillRounds < 2) {
      // Only ids that moved into the set — never one we just asked for and the
      // provider left out (that is the provider's answer, not a swap).
      const missing = candidateIds().filter((id) => !forecasts.get(id) && !need.includes(id));
      if (missing.length) {
        autoFillRounds++;
        void refreshForecast(false);
        return;
      }
    }
    const available = visibleForecasts();
    status = available.length
      ? cachedStatus(at ? "Past runs" : "Updated")
      : at
        ? "No archived model runs for this point and day."
        : "No forecast models returned wind data for this point.";
    const shouldRetry = need.some((id) => {
      const item = forecasts.get(id);
      return !item || forecastIsStale(item) || item.requestedHours < hours;
    });
    if (shouldRetry) scheduleForecastRetry();
    else scheduleForecastRefresh();
  } catch (error) {
    if (token !== loadToken || !mounted || (error as Error).name === "AbortError") return;
    const stale = visibleForecasts().length;
    status = stale
      ? cachedStatus(navigator.onLine ? "Refresh failed" : "Offline")
      : navigator.onLine
        ? "Forecast unavailable."
        : "Offline · no cached forecast";
    scheduleForecastRetry();
    deps.toast(error instanceof Error ? error.message : "Forecast request failed.", true);
  } finally {
    if (token === loadToken) {
      loading = false;
      renderAll();
    }
  }
}

function visibleForecasts(): HourlyForecast[] {
  const ids = candidateIds();
  const { startMs, endMs } = viewWindow();
  return ids.flatMap((id) => {
    const item = forecasts.get(id);
    if (!item || item.noData) return [];
    const cached = displayForecastCache.get(id);
    if (cached?.source === item && cached.startMs === startMs && cached.endMs === endMs) {
      return cached.value.times.length ? [cached.value] : [];
    }
    const value = sliceForecastWindow(item, startMs, endMs);
    displayForecastCache.set(id, { source: item, startMs, endMs, value });
    return value.times.length ? [value] : [];
  });
}

function visibleCompareForecasts(): HourlyForecast[] {
  return visibleForecasts().filter((item) => !hiddenCompareModels.has(item.modelId));
}

function modelFor(id: string): ForecastModel {
  return deps.provider.models.find((model) => model.id === id)!;
}

function chartOptions(): ForecastChartOptions {
  return {
    metrics: new Set(metrics),
    speedUnit,
    focusedLane,
    focusedModelId: presentation === "compare" ? hoveredCompareModel : null,
    showModelTracks: compareStyle === "models",
    // The combined chart never draws a details card over the lanes: the per-model
    // values live in the legend above it (renderCompareLegendValues) and the hour's
    // summary in the readout line; touch keeps its docked sheet.
    cursorDetails: presentation === "compare" ? "external" : "inline",
    modelLabels: new Map(
      deps.provider.models.map((model) => [model.id, `${model.provider} · ${model.label}`]),
    ),
    // A past day is marked where it starts (and "now" too, when the window reaches
    // it — where the archive hands over to the latest run).
    ...(atDay
      ? {
          markers: [
            { ms: markerHour(), label: dayLabel(atDay, true) },
            { ms: Date.now(), label: "now" },
          ],
        }
      : {}),
  };
}

function renderAll(): void {
  renderToolbar();
  renderSearchResults();
  renderModelPicker();
  renderDisplayOptions();
  renderCharts();
}

function renderFetchedAt(): void {
  const time = $("forecastFetchedAt") as HTMLTimeElement | null;
  if (!time) return;
  // A settled past day never changes: its age says nothing, so it isn't shown.
  const fetchedAt = viewSettled() ? null : oldestSelectedForecastFetchedAt();
  time.toggleAttribute("hidden", fetchedAt == null);
  if (fetchedAt == null) {
    time.removeAttribute("datetime");
    time.removeAttribute("title");
    time.removeAttribute("aria-label");
    const age = $("forecastFetchedAge");
    if (age) age.textContent = "";
    return;
  }
  const relative = ageLabel(fetchedAt);
  const exact = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(fetchedAt);
  $("forecastRefresh")?.setAttribute("title", `Refresh forecast now · updated ${relative}`);
  time.dateTime = new Date(fetchedAt).toISOString();
  time.title = `Oldest selected forecast fetched ${exact}`;
  time.setAttribute("aria-label", `Forecast last fetched ${relative}, at ${exact}`);
  const age = $("forecastFetchedAge");
  if (age) age.textContent = relative;
}

function renderToolbar(): void {
  const label = $("forecastPointLabel");
  if (label) label.textContent = point?.label ?? "No point selected";
  const stripLabel = $("forecastStripLabel");
  if (stripLabel) stripLabel.textContent = point?.label ?? "No point selected";
  $("forecastStripSearch")?.setAttribute(
    "aria-expanded",
    locationPickerOpen ? "true" : "false",
  );
  const stat = $("forecastStatus");
  if (stat) stat.textContent = status;
  renderFetchedAt();
  const refresh = $("forecastRefresh");
  refresh?.toggleAttribute("hidden", viewSettled());
  refresh?.toggleAttribute("disabled", !point || loading);
  refresh?.classList.toggle("loading", loading);
  refresh?.setAttribute("aria-label", loading ? "Refreshing forecast" : "Refresh forecast");
  const locate = $("forecastLocate");
  if (locate) {
    const locateLabel = locating ? "Locating your position…" : "Use my current location";
    locate.toggleAttribute("disabled", locating);
    locate.classList.toggle("locating", locating);
    locate.setAttribute("aria-busy", locating ? "true" : "false");
    locate.setAttribute("aria-label", locateLabel);
    locate.setAttribute("title", locateLabel);
  }
  const searchToggle = $("forecastSearchToggle");
  if (searchToggle) {
    searchToggle.classList.toggle("active", locationPickerOpen);
    searchToggle.setAttribute("aria-expanded", locationPickerOpen ? "true" : "false");
    searchToggle.setAttribute(
      "aria-label",
      locationPickerOpen ? "Close location search" : "Search locations",
    );
    searchToggle.setAttribute(
      "title",
      locationPickerOpen ? "Close location search" : "Search locations",
    );
  }
  $("forecastLocationPicker")?.toggleAttribute("hidden", !locationPickerOpen);
  const star = $("forecastPin");
  const favorite = !!point && !!store?.isFavorite(point);
  if (star) {
    star.toggleAttribute("disabled", !point);
    star.classList.toggle("active", favorite);
    star.setAttribute("aria-pressed", favorite ? "true" : "false");
    star.setAttribute("aria-label", favorite ? "Unpin this location" : "Pin this location");
    star.setAttribute("title", favorite ? "Unpin this location" : "Pin this location");
  }
  $("forecastPointTitle")?.toggleAttribute("hidden", !!renameMode);
  $("forecastRenameForm")?.toggleAttribute("hidden", !renameMode);
  $("forecastRename")?.toggleAttribute("hidden", !favorite || !!renameMode);
  document.querySelectorAll<HTMLButtonElement>("#forecastRange button").forEach((button) => {
    const active = Number(button.dataset.days) === days;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  rangeMenu?.sync();
  renderWhen();
}

/** The "When" switch: Now, or the picked past day (its button opens the calendar). */
function renderWhen(): void {
  const now = document.querySelector<HTMLButtonElement>('#forecastWhen [data-when="now"]');
  const date = document.querySelector<HTMLButtonElement>('#forecastWhen [data-when="date"]');
  if (!now || !date) return;
  now.classList.toggle("active", !atDay);
  now.setAttribute("aria-pressed", String(!atDay));
  date.classList.toggle("active", !!atDay);
  date.setAttribute("aria-pressed", String(!!atDay));
  const text = date.querySelector<HTMLElement>(".fc-when-day");
  const short = date.querySelector<HTMLElement>(".fc-when-short");
  // The year only when it isn't this one — the row stays on one line.
  const thisYear = atDay?.slice(0, 4) === todayInZone().slice(0, 4);
  if (text) text.textContent = atDay ? dayLabel(atDay, thisYear) : "Past day";
  if (short) short.textContent = atDay ? dayLabel(atDay, true) : "Past";
  date.title = atDay
    ? `Showing the models' archived runs for ${dayLabel(atDay)} — pick another day`
    : "Look back: show what the models ran for a past day";
  $("forecastView")?.classList.toggle("fc-past", !!atDay);
  // Live text in the row changed (a date label, "Updated …"): re-fit it.
  const row = document.querySelector<HTMLElement>(".fc-option-row");
  if (row) refold(row);
}

function openWhenPicker(anchor: HTMLElement): void {
  const today = todayInZone();
  openDatePicker({
    anchor,
    parent: document.body,
    value: atDay,
    min: "2016-01-01",
    max: today,
    esc: deps.esc,
    icons: { chevLeft: icon("chevLeft"), chevRight: icon("chevRight"), clear: icon("x") },
    onPick: (day) => setAtDay(day === today ? null : day),
    ...(atDay ? { onClear: () => setAtDay(null) } : {}),
  });
}

function renderModelPicker(): void {
  const host = $("forecastModelsList");
  if (!host) return;
  const checked = new Set(candidateIds());
  const available = new Set(
    [...forecasts.values()].filter((f) => !f.noData).map((f) => f.modelId),
  );
  const grouped = new Map<string, ForecastModel[]>();
  for (const model of deps.provider.models) {
    const list = grouped.get(model.provider) ?? [];
    list.push(model);
    grouped.set(model.provider, list);
  }
  host.innerHTML = [...grouped]
    .map(([provider, models]) => {
      const selectedCount = models.filter((model) => checked.has(model.id)).length;
      const state =
        selectedCount === 0 ? "none" : selectedCount === models.length ? "all" : "mixed";
      const nextAction = state === "all" ? "Clear" : "Select";
      return (
        `<fieldset><legend><button type="button" class="fc-model-group ${state}" ` +
        `data-model-group="${deps.esc(provider)}" aria-pressed="${state === "mixed" ? "mixed" : state === "all"}" ` +
        `title="${nextAction} all ${deps.esc(provider)} models"><i aria-hidden="true"></i>` +
        `<span>${deps.esc(provider)}</span><small>${selectedCount}/${models.length}</small></button></legend>` +
        models
          .map(
            (model) =>
              `<label class="fc-model-opt ${available.has(model.id) ? "available" : ""}">` +
              `<input type="checkbox" data-model="${model.id}" ${checked.has(model.id) ? "checked" : ""}>` +
              `<span>${deps.esc(model.label)} <small>${deps.esc(model.resolution)} · ${model.nativeHours}h native · ${model.horizonDays}d</small></span></label>`,
          )
          .join("") +
        `</fieldset>`
      );
    })
    .join("");
  const count = $("forecastModelCount");
  if (count) count.textContent = `${visibleForecasts().length} shown`;
  const recommended = new Set(recommendedModelIds());
  const isRecommended =
    checked.size === recommended.size && [...checked].every((id) => recommended.has(id));
  const recBtn = $("forecastModelsRecommended");
  if (recBtn) recBtn.textContent = `Best for this spot · ${recommended.size}`;
  const presets: Array<[string, boolean]> = [
    ["forecastModelsRecommended", isRecommended],
    ["forecastModelsReset", checked.size === deps.provider.models.length],
    ["forecastModelsClear", checked.size === 0],
  ];
  for (const [id, active] of presets) {
    const button = $(id);
    button?.classList.toggle("active", active);
    button?.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

function renderDisplayOptions(): void {
  document
    .querySelectorAll<HTMLButtonElement>("#forecastSpeedUnit button[data-speed-unit]")
    .forEach((button) => {
      button.classList.toggle("active", button.dataset.speedUnit === speedUnit);
      button.setAttribute(
        "aria-pressed",
        button.dataset.speedUnit === speedUnit ? "true" : "false",
      );
    });
  document
    .querySelectorAll<HTMLButtonElement>("#forecastPresentation button[data-presentation]")
    .forEach((button) => {
      button.classList.toggle("active", button.dataset.presentation === presentation);
      button.setAttribute(
        "aria-pressed",
        button.dataset.presentation === presentation ? "true" : "false",
      );
    });
  presentationMenu?.sync();
  const enabled = new Set(metrics);
  document
    .querySelectorAll<HTMLInputElement>("#forecastMetricList input[data-forecast-metric]")
    .forEach((input) => {
      input.checked = enabled.has(input.dataset.forecastMetric as ForecastMetric);
    });
  document
    .querySelectorAll<HTMLElement>("#forecastLegend [data-forecast-metric]")
    .forEach((item) => {
      item.classList.toggle(
        "hidden",
        !enabled.has(item.dataset.forecastMetric as ForecastMetric),
      );
    });
  const comparisonLegend = $("forecastCompareLegend");
  if (comparisonLegend) {
    const shown = visibleForecasts();
    const hiddenCount = shown.filter((item) => hiddenCompareModels.has(item.modelId)).length;
    comparisonLegend.classList.toggle("hidden", presentation !== "compare" || !shown.length);
    // The Consensus / All lines seg is built once and its active state flipped in place
    // — a seg rebuilt from markup would lose its sliding thumb.
    let seg = comparisonLegend.querySelector<HTMLElement>(":scope > .fc-compare-style");
    if (!seg) {
      comparisonLegend.innerHTML =
        `<span class="seg fc-compare-style" role="group" aria-label="Comparison detail"><button type="button" data-compare-style="consensus" aria-label="Consensus — model minimum–maximum range with bold median" title="Model minimum–maximum range with a bold median">${icon("band")}Consensus</button><button type="button" data-compare-style="models">${icon("lines")}All lines</button></span>` +
        // The model list folds behind this button (dots in each model's colour).
        `<button type="button" class="fc-models-peek" aria-controls="forecastCompareModels"></button>` +
        `<span class="fc-model-list" id="forecastCompareModels"></span>`;
      seg = comparisonLegend.querySelector<HTMLElement>(":scope > .fc-compare-style")!;
      const peekBtn = comparisonLegend.querySelector<HTMLElement>(".fc-models-peek")!;
      const setOpen = (open: boolean): void => {
        comparisonLegend.classList.toggle("open", open);
        peekBtn.setAttribute("aria-expanded", String(open));
        peekBtn.title = open ? "Fold the model list" : "Show the model list";
      };
      setOpen(readModelsOpen());
      peekBtn.addEventListener("click", () => {
        const open = !comparisonLegend.classList.contains("open");
        setOpen(open);
        try {
          localStorage.setItem(MODELS_OPEN_KEY, open ? "1" : "0");
        } catch {
          /* storage blocked: the fold still works for this visit */
        }
      });
    }
    const peek = comparisonLegend.querySelector<HTMLElement>(":scope > .fc-models-peek");
    if (peek) {
      const on = shown.filter((i) => !hiddenCompareModels.has(i.modelId)).length;
      peek.innerHTML =
        `<span class="fc-peek-dots">${shown
          .map(
            (i) =>
              `<i style="--model-color:${forecastModelColor(i.modelId)}"${hiddenCompareModels.has(i.modelId) ? ' class="off"' : ""}></i>`,
          )
          .join("")}</span>` +
        `<span>${on === shown.length ? `${shown.length} models` : `${on} of ${shown.length} models`}</span>` +
        `<svg class="fc-peek-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
    }
    for (const b of seg.querySelectorAll<HTMLButtonElement>("button")) {
      const on = b.dataset.compareStyle === compareStyle;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    const list = comparisonLegend.querySelector<HTMLElement>(":scope > .fc-model-list")!;
    const sig = `${shown.map((i) => i.modelId).join(",")}|${[...hiddenCompareModels].join(",")}|${hoveredCompareModel ?? ""}`;
    if (list.dataset.sig !== sig) list.dataset.sig = sig;
    list.innerHTML =
      shown
        .map((item) => {
          const model = modelFor(item.modelId);
          const active = !hiddenCompareModels.has(item.modelId);
          const focused = active && hoveredCompareModel === item.modelId;
          const color = forecastModelColor(item.modelId);
          return `<button type="button" class="fc-track-toggle${active ? " active" : ""}${focused ? " focused" : ""}" style="--model-color:${color}" data-compare-model="${deps.esc(item.modelId)}" aria-pressed="${active}" title="${active ? "Hide" : "Show"} ${deps.esc(`${model.provider} ${model.label}`)}; double-click to isolate"><i></i><span>${deps.esc(model.provider)} · ${deps.esc(model.label)}</span><em class="fc-track-val" aria-hidden="true"></em></button>`;
        })
        .join("") +
      (hiddenCount
        ? `<button type="button" class="fc-tracks-reset" id="forecastCompareShowAll">Show all</button>`
        : "");
  }
  renderTableControls();
}

const FORECAST_HOUR_MS = 3_600_000;

function updateTableNowMarker(now = Date.now()): void {
  const host = $("forecastCharts");
  if (!host || presentation !== "textual") return;
  const currentHour = markerHour(now);
  host.querySelectorAll<HTMLElement>("[data-time]").forEach((row) => {
    const t = Number(row.dataset.time);
    row.classList.toggle("current", t === currentHour);
    row.classList.toggle("past", t < currentHour);
  });
}

function scheduleForecastNowMarker(): void {
  if (forecastNowTimer) clearTimeout(forecastNowTimer);
  forecastNowTimer = null;
  if (!mounted) return;
  const now = Date.now();
  updateTableNowMarker(now);
  // The idle map shows "now": move it on to the new hour.
  if (selectedTime == null) syncMapWeather();
  const delay = FORECAST_HOUR_MS - (now % FORECAST_HOUR_MS) + 50;
  forecastNowTimer = setTimeout(() => scheduleForecastNowMarker(), delay);
}

/** Each enabled measure is its own table (wind carries the direction arrow inline). */
function tableMetricOptions(): ForecastMetric[] {
  const enabled = new Set(metrics);
  return DEFAULT_FORECAST_METRICS.filter((metric) => enabled.has(metric));
}

function activeTableMetric(): ForecastMetric {
  const options = tableMetricOptions();
  if (!options.includes(tableMetric) && options[0]) tableMetric = options[0];
  return tableMetric;
}

function tableMetricLabel(metric: ForecastMetric): string {
  if (metric === "windSpeed") return "Wind";
  if (metric === "windGust") return "Gusts";
  if (metric === "windDirection") return "Direction";
  if (metric === "precipitation") return "Rain";
  if (metric === "temperature") return "Temperature";
  if (metric === "pressure") return "Pressure";
  return "Cloud";
}

function tableMetricUnit(metric: ForecastMetric): string {
  if (metric === "windSpeed")
    return `${speedUnitLabel(speedUnit)} · the arrow points where the wind blows to`;
  if (metric === "windGust") return speedUnitLabel(speedUnit);
  if (metric === "windDirection") return "from · degrees";
  if (metric === "precipitation") return "mm";
  if (metric === "temperature") return "°C";
  if (metric === "pressure") return "hPa";
  return "%";
}

function tableMetricShortUnit(metric: ForecastMetric): string {
  if (metric === "windSpeed" || metric === "windGust") return speedUnitLabel(speedUnit);
  if (metric === "windDirection") return "°";
  if (metric === "precipitation") return "mm";
  if (metric === "temperature") return "°C";
  if (metric === "pressure") return "hPa";
  return "%";
}

function tableMetricIcon(metric: ForecastMetric): string {
  const paths: Record<ForecastMetric, string> = {
    windSpeed: '<path d="M3 7h10a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 17h7"/>',
    windGust: '<path d="M3 7h10a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 17h7"/>',
    windDirection: '<path d="m12 3 4 9-4-2-4 2 4-9Z"/><path d="M12 10v11"/>',
    precipitation: '<path d="M12 3s-5 5.7-5 10a5 5 0 0 0 10 0c0-4.3-5-10-5-10Z"/>',
    temperature: '<path d="M10 14.8V5a2 2 0 1 1 4 0v9.8a4 4 0 1 1-4 0Z"/><path d="M12 11v6"/>',
    pressure:
      '<circle cx="12" cy="13" r="8"/><path d="m12 13 4-4M7 18l-1.5 1.5M17 18l1.5 1.5"/>',
    cloudCover: '<path d="M7 18h10a4 4 0 0 0 .5-8 6 6 0 0 0-11.4 1.7A3.2 3.2 0 0 0 7 18Z"/>',
  };
  return `<svg class="mi fc-table-metric-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[metric]}</svg>`;
}

function renderTableControls(): void {
  const host = $("forecastTableControls");
  if (!host) return;
  const options = tableMetricOptions();
  const shown = presentation === "textual" && options.length > 0;
  host.classList.toggle("hidden", !shown);
  if (!shown) {
    host.innerHTML = "";
    delete host.dataset.sig;
    return;
  }
  const metric = activeTableMetric();
  const sig = options.join(",");
  if (host.dataset.sig !== sig) {
    // The option set changed: rebuild. Otherwise the seg persists and only its active
    // button flips, so the thumb slides.
    host.dataset.sig = sig;
    host.innerHTML =
      `<b>Measure</b>` +
      (options.length > 1
        ? `<span class="seg" role="group" aria-label="Table measure">${options
            .map((option) => {
              const label = tableMetricLabel(option);
              return `<button type="button" data-table-metric="${option}" aria-label="${deps.esc(label)}" title="${deps.esc(label)}">${tableMetricIcon(option)}<span>${deps.esc(label)}</span></button>`;
            })
            .join("")}</span>`
        : `<span class="fc-table-measure">${deps.esc(tableMetricLabel(metric))}</span>`) +
      `<small><span class="fc-table-unit-wide"></span><span class="fc-table-unit-narrow"></span></small>`;
  }
  for (const b of host.querySelectorAll<HTMLButtonElement>("[data-table-metric]")) {
    const on = b.dataset.tableMetric === metric;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  }
  const unit = host.querySelector<HTMLElement>("small");
  if (unit) {
    unit.setAttribute("aria-label", tableMetricUnit(metric));
    const wide = unit.querySelector<HTMLElement>(".fc-table-unit-wide");
    const narrow = unit.querySelector<HTMLElement>(".fc-table-unit-narrow");
    if (wide) wide.textContent = tableMetricUnit(metric);
    if (narrow) narrow.textContent = tableMetricShortUnit(metric);
  }
}

function modelHeader(model: ForecastModel, stale: boolean): string {
  const name = `${model.provider} ${model.label}`;
  const selected = selectedTableModel === model.id;
  return (
    `<header title="${deps.esc(name)}"><b>${deps.esc(model.provider)}</b><span>${deps.esc(model.label)}</span>` +
    `<small>${deps.esc(model.resolution)} · ${model.nativeHours}h native${stale ? " · stale" : ""}</small>` +
    `<span class="fc-model-compact"><span class="fc-model-compact-text"><b>${deps.esc(model.provider)}</b> ${deps.esc(model.label)}</span></span>` +
    (presentation === "textual"
      ? `<button type="button" class="fc-model-reveal" data-table-model="${deps.esc(model.id)}" aria-pressed="${selected}" aria-label="${selected ? "Hide" : "Show"} details for ${deps.esc(name)}" title="${selected ? "Hide" : "Show"} details for ${deps.esc(name)}"><svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg></button>`
      : "") +
    `</header>`
  );
}

// -- Table mode: a timetable ------------------------------------------------------
// Hours run DOWN the page (a day heading between days), models ACROSS — a consensus
// column first when more than one model is shown. One figure per cell, tinted by its
// magnitude so a windy afternoon or a wet evening stands out before you read a number;
// the wind cell carries a small arrow pointing where the wind blows to.

interface TableCell {
  text: string;
  /** Tint strength 0..~0.6 (0 = none). */
  heat: number;
  /** Which tint: the heat token's suffix (wind / rain / warm / cold / cloud). */
  hue: string;
  /** Wind FROM-direction to draw as an arrow, when the measure carries one. */
  dir?: number | null;
  /** Soft figure (a 0 mm hour, a calm hour). */
  quiet?: boolean;
}

interface HourValues {
  speed: number | null;
  gust: number | null;
  dir: number | null;
  rain: number | null;
  temp: number | null;
  pressure: number | null;
  cloud: number | null;
}

const windHeat = (kmh: number): number => 0.55 * Math.min(1, kmh / 45) ** 1.15;
const rainHeat = (mm: number): number =>
  mm < 0.05 ? 0 : 0.12 + 0.5 * Math.min(1, mm / 4) ** 0.7;

function tableCellFor(metric: ForecastMetric, v: HourValues): TableCell | null {
  const wind = (kmh: number): string =>
    convertWindSpeed(kmh, speedUnit).toFixed(speedUnit === "kmh" ? 0 : 1);
  switch (metric) {
    case "windSpeed":
      if (v.speed == null) return null;
      return {
        text: wind(v.speed),
        heat: windHeat(v.speed),
        hue: "wind",
        dir: v.dir,
        quiet: v.speed < 3,
      };
    case "windGust":
      if (v.gust == null) return null;
      return { text: wind(v.gust), heat: windHeat(v.gust), hue: "wind" };
    case "windDirection":
      if (v.dir == null) return null;
      return { text: compassFrom(v.dir), heat: 0, hue: "wind", dir: v.dir };
    case "precipitation":
      if (v.rain == null) return null;
      return {
        text: v.rain < 0.05 ? "0" : v.rain.toFixed(1),
        heat: rainHeat(v.rain),
        hue: "rain",
        quiet: v.rain < 0.05,
      };
    case "temperature": {
      if (v.temp == null) return null;
      const t = v.temp;
      const cold = t <= 12;
      const warm = t >= 18;
      return {
        text: `${Math.round(t)}°`,
        heat: cold
          ? 0.5 * Math.min(1, (12 - t) / 14)
          : warm
            ? 0.5 * Math.min(1, (t - 18) / 14)
            : 0,
        hue: cold ? "cold" : "warm",
      };
    }
    case "pressure":
      if (v.pressure == null) return null;
      return { text: String(Math.round(v.pressure)), heat: 0, hue: "cloud" };
    default:
      if (v.cloud == null) return null;
      return {
        text: `${Math.round(v.cloud)}`,
        heat: (v.cloud / 100) * 0.35,
        hue: "cloud",
        quiet: v.cloud < 10,
      };
  }
}

function tableCellHtml(cell: TableCell | null, extraClass = ""): string {
  if (!cell) return `<div class="fc-tt-cell empty${extraClass}" role="cell">·</div>`;
  const arrow =
    cell.dir == null
      ? ""
      : `<i class="fc-tt-arrow" style="transform:rotate(${windTravelDeg(cell.dir).toFixed(0)}deg)" title="from ${compassFrom(cell.dir)} · ${Math.round(cell.dir)}°"></i>`;
  const style =
    cell.heat > 0.005
      ? ` style="--h:${cell.heat.toFixed(3)};--heat:var(--fc-heat-${cell.hue})"`
      : "";
  return `<div class="fc-tt-cell${cell.quiet ? " quiet" : ""}${extraClass}" role="cell"${style}>${cell.text}${arrow}</div>`;
}

function timetableHtml(
  shown: HourlyForecast[],
  timeline: ReturnType<typeof sharedForecastTimeline>,
  metric: ForecastMetric,
): string {
  const dayFmt = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    weekday: "long",
    day: "numeric",
    month: "short",
  });
  const dayKeyFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const hourFmt = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const indexes = shown.map((item) => new Map(item.times.map((time, index) => [time, index])));
  const currentHour = markerHour();
  const consensus = shown.length > 1;
  const head =
    `<div class="fc-tt-head" role="row"><div class="fc-tt-corner" role="columnheader">Local time</div>` +
    (consensus
      ? `<div class="fc-tt-col cons" role="columnheader" title="The median of the ${shown.length} models shown (directions: their mean)"><b>Consensus</b><small>median of ${shown.length}</small></div>`
      : "") +
    shown
      .map((item) => {
        const model = modelFor(item.modelId);
        const name = `${model.provider} ${model.label}`;
        const stale = forecastIsStale(item);
        const selected = selectedTableModel === model.id;
        return (
          `<div class="fc-tt-col" role="columnheader" style="--mc:${forecastModelColor(model.id)}" title="${deps.esc(name)} · ${deps.esc(model.resolution)} · ${model.nativeHours}h native${stale ? " · stale" : ""}">` +
          `<b>${deps.esc(model.provider)}</b><span>${deps.esc(model.label)}</span><small>${deps.esc(model.resolution)}${stale ? " · stale" : ""}</small>` +
          `<button type="button" class="fc-model-reveal fc-tt-info" data-table-model="${deps.esc(model.id)}" aria-pressed="${selected}" aria-label="${selected ? "Hide" : "Show"} details for ${deps.esc(name)}" title="${selected ? "Hide" : "Show"} details for ${deps.esc(name)}"><svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg></button>` +
          `</div>`
        );
      })
      .join("") +
    `</div>`;
  const rows: string[] = [];
  let previousDay = "";
  for (let offset = 0; offset < timeline.hours; offset++) {
    const time = timeline.startMs + offset * FORECAST_HOUR_MS;
    const dayKey = dayKeyFmt.format(time);
    if (dayKey !== previousDay) {
      rows.push(
        `<div class="fc-tt-day" role="rowheader">${deps.esc(dayFmt.format(time))}</div>`,
      );
      previousDay = dayKey;
    }
    const values: Array<HourValues | null> = shown.map((item, k) => {
      const i = indexes[k].get(time);
      if (i == null) return null;
      return {
        speed: item.windSpeedKmh[i],
        gust: item.windGustKmh[i],
        dir: item.windDirectionDeg[i],
        rain: item.precipitationMm[i],
        temp: item.temperatureC[i],
        pressure: item.pressureHpa[i],
        cloud: item.cloudCoverPct[i],
      };
    });
    let cons = "";
    if (consensus) {
      const pick = (key: Exclude<keyof HourValues, "dir">): number | null =>
        median(values.flatMap((v) => (v && v[key] != null ? [v[key] as number] : [])));
      const dirs = values.flatMap((v) => (v && v.dir != null ? [v.dir] : []));
      const any = values.some((v) => v);
      cons = tableCellHtml(
        any
          ? tableCellFor(metric, {
              speed: pick("speed"),
              gust: pick("gust"),
              dir: meanDirection(dirs),
              rain: pick("rain"),
              temp: pick("temp"),
              pressure: pick("pressure"),
              cloud: pick("cloud"),
            })
          : null,
        " cons",
      );
    }
    const cells = values
      .map((v) => tableCellHtml(v ? tableCellFor(metric, v) : null))
      .join("");
    const classes = [
      "fc-tt-row",
      time < currentHour ? "past" : "",
      time === currentHour ? "current" : "",
      time === selectedTime ? "selected" : "",
    ]
      .filter(Boolean)
      .join(" ");
    rows.push(
      `<div class="${classes}" role="row" data-time="${time}"><div class="fc-tt-time" role="rowheader">${deps.esc(hourFmt.format(time))}</div>${cons}${cells}</div>`,
    );
  }
  return `<div class="fc-tt" style="--cols:${shown.length + (consensus ? 1 : 0)}">${head}${rows.join("")}</div>`;
}

function updateTableSelection(): void {
  const host = $("forecastCharts");
  if (!host) return;
  host.querySelectorAll("[data-time].selected").forEach((cell) => {
    cell.classList.remove("selected");
  });
  if (selectedTime == null) return;
  host.querySelectorAll(`[data-time="${selectedTime}"]`).forEach((cell) => {
    cell.classList.add("selected");
  });
}

function renderCharts(): void {
  const host = $("forecastCharts");
  if (!host) return;
  const shown = visibleForecasts();
  if (!point || !shown.length || !metrics.length) {
    const empty = !point
      ? "Pick a point on the map or search for a location to compare forecasts."
      : !metrics.length
        ? "Choose at least one displayed variable."
        : status;
    host.innerHTML = `<div class="stats-empty">${deps.esc(empty)}</div>`;
    renderReadout();
    return;
  }
  const options = chartOptions();
  const timeline = sharedForecastTimeline(shown);
  const isTable = presentation === "textual";
  const isCompare = presentation === "compare";
  const selectedTableMetric = isTable ? activeTableMetric() : null;
  const compared = isCompare ? visibleCompareForecasts() : shown;
  const width = chartWidthForHours(
    timeline.hours,
    Math.max(620, host.clientWidth - (isCompare ? 0 : 190)),
  );
  // Side by side, the chart panel owns its column's height — fill it. Otherwise the
  // combined chart takes a viewport share (more when the map is hidden).
  const height = isCompare
    ? sideBySide()
      ? Math.max(420, host.clientHeight - 2)
      : forecastComparisonHeight(window.innerHeight, mapCollapsed)
    : forecastChartHeight(options.metrics);
  const oldScroll = host.scrollLeft;
  const oldScrollTop = host.scrollTop;
  const presentationChanged = renderedPresentation !== presentation;
  renderedPresentation = presentation;
  rowObserver?.disconnect();
  host.classList.toggle("textual-mode", isTable);
  host.classList.toggle("compare-mode", isCompare);
  host.setAttribute("role", isTable ? "table" : "application");
  host.setAttribute(
    "aria-label",
    isTable
      ? `Hourly ${tableMetricLabel(selectedTableMetric!)} comparison table`
      : isCompare
        ? "Combined forecast model spread chart"
        : "Forecast model comparison",
  );
  $("forecastLegend")?.classList.toggle("table-hidden", isTable);
  const rows = shown
    .map((item) => {
      const model = modelFor(item.modelId);
      const stale = forecastIsStale(item);
      return (
        `<article class="fc-model-row" data-model-row="${model.id}">` +
        modelHeader(model, stale) +
        (isTable
          ? ""
          : stickyWrap(
              `<canvas style="width:${width}px;height:${height}px" aria-label="Hourly forecast from ${deps.esc(model.provider)} ${deps.esc(model.label)}"></canvas>`,
              false,
            )) +
        `</article>`
      );
    })
    .join("");
  host.innerHTML = isTable
    ? timetableHtml(shown, timeline, selectedTableMetric!)
    : isCompare
      ? compared.length
        ? stickyWrap(
            `<canvas class="fc-compare-canvas" style="width:${width}px;height:${height}px" aria-label="Combined hourly forecast from ${compared.length} enabled models"></canvas>`,
            true,
          )
        : `<div class="fc-compare-empty" style="height:${height}px">All model tracks are hidden. Enable one in the legend above.</div>`
      : rows;
  host.scrollLeft = presentationChanged ? 0 : oldScroll;
  host.scrollTop = oldScrollTop;
  if (isTable) {
    updateTableNowMarker();
    // The sticky day line sits under the sticky header, whose height depends on the
    // width (names take two lines on a phone) — measure it.
    const tt = host.querySelector<HTMLElement>(".fc-tt");
    const headH = host.querySelector<HTMLElement>(".fc-tt-head")?.offsetHeight ?? 58;
    tt?.style.setProperty("--tt-head", `${headH}px`);
    if (presentationChanged) {
      // Open on the current hour: just under the sticky head + day line.
      const now = host.querySelector<HTMLElement>(".fc-tt-row.current");
      if (now) {
        const top = now.getBoundingClientRect().top - host.getBoundingClientRect().top;
        host.scrollTop = Math.max(0, host.scrollTop + top - headH - 32);
      }
    }
    renderReadout();
    return;
  }
  const scales = sharedForecastScales(shown, options);
  if (isCompare) {
    const canvas = host.querySelector<HTMLCanvasElement>(".fc-compare-canvas");
    if (canvas) {
      drawForecastComparison(
        canvas,
        compared,
        sharedForecastScales(compared, options),
        timeline,
        selectedTime,
        zone,
        options,
      );
      canvas.dataset.drawn = "1";
      syncStickyAxes(canvas);
    }
    renderReadout();
    return;
  }
  const drawRow = (row: Element): void => {
    const modelId = (row as HTMLElement).dataset.modelRow;
    const item = modelId ? forecasts.get(modelId) : null;
    const canvas = row.querySelector<HTMLCanvasElement>("canvas");
    if (!item || !canvas) return;
    drawForecastRow(canvas, item, scales, timeline, selectedTime, zone, options);
    canvas.dataset.drawn = "1";
    syncStickyAxes(canvas);
  };
  if (typeof IntersectionObserver === "function") {
    rowObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) drawRow(entry.target);
      },
      { root: host, rootMargin: "300px 0px" },
    );
    host.querySelectorAll(".fc-model-row").forEach((row) => {
      rowObserver?.observe(row);
    });
  } else {
    host.querySelectorAll(".fc-model-row").forEach(drawRow);
  }
  renderReadout();
}

/**
 * A chart canvas inside a wrapper with sticky copies of its axes, so a scrolled chart
 * keeps them in view: the y gutter (units + ticks) pinned left, the combined chart's
 * time header pinned top, and a corner naming the day at the left edge once the chart
 * is scrolled sideways. The copies are pointer-transparent: hover still hits the chart.
 */
function stickyWrap(canvas: string, header: boolean): string {
  return (
    `<div class="fc-canvas-wrap${header ? " has-header" : ""}">${canvas}` +
    `<canvas class="fc-axis-y" aria-hidden="true"></canvas>` +
    (header ? `<canvas class="fc-axis-x" aria-hidden="true"></canvas>` : "") +
    `<span class="fc-axis-day" aria-hidden="true"></span></div>`
  );
}

/** Repaint a chart's sticky axis copies from its own pixels (after every draw). */
function syncStickyAxes(canvas: HTMLCanvasElement): void {
  const wrap = canvas.parentElement;
  if (!wrap?.classList.contains("fc-canvas-wrap")) return;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = canvas.width / w;
  const bg = getComputedStyle($("forecastCharts") ?? canvas).backgroundColor;
  const copy = (target: HTMLCanvasElement | null, cw: number, ch: number): void => {
    if (!target) return;
    target.style.width = `${cw}px`;
    target.style.height = `${ch}px`;
    target.width = Math.round(cw * dpr);
    target.height = Math.round(ch * dpr);
    const ctx = target.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, target.width, target.height);
    ctx.drawImage(
      canvas,
      0,
      0,
      target.width,
      target.height,
      0,
      0,
      target.width,
      target.height,
    );
  };
  copy(wrap.querySelector<HTMLCanvasElement>(".fc-axis-y"), FORECAST_PLOT_LEFT, h);
  copy(wrap.querySelector<HTMLCanvasElement>(".fc-axis-x"), w, FORECAST_AXIS_HEADER);
  // A per-model row's gutter pins just right of its sticky model name.
  const rowHead = wrap.parentElement?.querySelector<HTMLElement>(":scope > header");
  if (rowHead) wrap.style.setProperty("--fc-axis-left", `${rowHead.offsetWidth}px`);
  updateAxisDays();
}

/** The corner label: which day sits at the chart's left edge (once scrolled sideways). */
function updateAxisDays(): void {
  const host = $("forecastCharts");
  if (!host) return;
  const timeline = sharedForecastTimeline(visibleForecasts());
  const hostLeft = host.getBoundingClientRect().left + host.clientLeft;
  // Built like the chart's own day labels ("Tue 13") — a combined format reorders
  // them in some locales.
  const weekday = new Intl.DateTimeFormat(undefined, { timeZone: zone, weekday: "short" });
  const dayNum = new Intl.DateTimeFormat(undefined, { timeZone: zone, day: "numeric" });
  const fmt = { format: (ms: number) => `${weekday.format(ms)} ${dayNum.format(ms)}` };
  for (const wrap of host.querySelectorAll<HTMLElement>(".fc-canvas-wrap")) {
    const label = wrap.querySelector<HTMLElement>(".fc-axis-day");
    const canvas = wrap.querySelector<HTMLCanvasElement>("canvas");
    if (!label || !canvas) continue;
    const offset = Number.parseFloat(wrap.style.getPropertyValue("--fc-axis-left")) || 0;
    const x = hostLeft + offset + FORECAST_PLOT_LEFT - canvas.getBoundingClientRect().left;
    const text =
      x > FORECAST_PLOT_LEFT + 4 && timeline.hours > 1
        ? fmt.format(hourTimeAtX(x, canvas.clientWidth, timeline))
        : "";
    if (label.textContent !== text) label.textContent = text;
    label.classList.toggle("on", !!text);
  }
}

/** Redraw only rows that have been painted; the observer paints newly visible rows. */
function redrawCharts(): void {
  const host = $("forecastCharts");
  const shown = visibleForecasts();
  if (!host || !shown.length || !metrics.length) return;
  if (presentation === "textual") {
    updateTableSelection();
    return;
  }
  const options = chartOptions();
  const scales = sharedForecastScales(shown, options);
  const timeline = sharedForecastTimeline(shown);
  if (presentation === "compare") {
    const compared = visibleCompareForecasts();
    const canvas = host.querySelector<HTMLCanvasElement>('.fc-compare-canvas[data-drawn="1"]');
    if (canvas && compared.length) {
      drawForecastComparison(
        canvas,
        compared,
        sharedForecastScales(compared, options),
        timeline,
        selectedTime,
        zone,
        options,
      );
      syncStickyAxes(canvas);
    }
    return;
  }
  for (const item of shown) {
    const canvas = host.querySelector<HTMLCanvasElement>(
      `[data-model-row="${item.modelId}"] canvas[data-drawn="1"]`,
    );
    if (canvas) {
      drawForecastRow(canvas, item, scales, timeline, selectedTime, zone, options);
      syncStickyAxes(canvas);
    }
  }
}

function isMobileDetail(): boolean {
  return window.matchMedia?.("(max-width: 760px)").matches ?? window.innerWidth <= 760;
}

function detailHeightBounds(): { min: number; max: number } {
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const max = Math.max(1, Math.floor(viewportHeight * DETAIL_MAX_VIEWPORT_SHARE));
  return { min: Math.min(DETAIL_MIN_HEIGHT, max), max };
}

function clampDetailHeight(height: number): number {
  const { min, max } = detailHeightBounds();
  return Math.max(min, Math.min(max, Math.round(height)));
}

function applyDetailHeight(): void {
  const sheet = $("forecastCompareDetail");
  if (!sheet) return;
  const resized = isMobileDetail() && compareDetailHeightPx != null;
  sheet.classList.toggle("resized", resized);
  sheet.style.height = resized ? `${clampDetailHeight(compareDetailHeightPx!)}px` : "";
}

function onDetailResizeStart(event: PointerEvent): void {
  const handle = (event.target as HTMLElement).closest<HTMLElement>(
    ".fc-detail-resize-handle",
  );
  const sheet = $("forecastCompareDetail");
  if (!handle || !sheet || !isMobileDetail() || sheet.classList.contains("hidden")) return;
  detailResize = {
    pointerId: event.pointerId,
    startY: event.clientY,
    startHeight: sheet.getBoundingClientRect().height,
    originalHeight: compareDetailHeightPx,
    handle,
  };
  handle.classList.add("dragging");
  handle.setPointerCapture(event.pointerId);
  event.preventDefault();
}

function onDetailResizeMove(event: PointerEvent): void {
  if (!detailResize || detailResize.pointerId !== event.pointerId) return;
  compareDetailHeightPx = clampDetailHeight(
    detailResize.startHeight + detailResize.startY - event.clientY,
  );
  applyDetailHeight();
}

function onDetailResizeEnd(event: PointerEvent): void {
  if (!detailResize || detailResize.pointerId !== event.pointerId) return;
  detailResize.handle.classList.remove("dragging");
  if (event.type === "pointercancel") {
    compareDetailHeightPx = detailResize.originalHeight;
    applyDetailHeight();
  } else if (compareDetailHeightPx != null) {
    void store?.setPrefs({ compareDetailHeightPx });
  }
  detailResize = null;
}

function onDetailResizeKeydown(event: KeyboardEvent): void {
  if (!(event.target as HTMLElement).classList.contains("fc-detail-resize-handle")) return;
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  const sheet = $("forecastCompareDetail");
  if (!sheet || !isMobileDetail()) return;
  compareDetailHeightPx = clampDetailHeight(
    sheet.getBoundingClientRect().height + (event.key === "ArrowUp" ? 40 : -40),
  );
  applyDetailHeight();
  void store?.setPrefs({ compareDetailHeightPx });
  event.preventDefault();
}

function stepCompareDetailHour(step: -1 | 1): void {
  if (selectedTime == null || !focusedLane || selectionSource !== "touch") return;
  const timeline = sharedForecastTimeline(visibleForecasts());
  const next = Math.max(
    timeline.startMs,
    Math.min(timeline.endMs, selectedTime + step * FORECAST_HOUR_MS),
  );
  if (next === selectedTime) return;
  selectedTime = next;
  redrawCharts();
  renderReadout();
}

function renderCompareDetailSheet(): void {
  const sheet = $("forecastCompareDetail");
  const compared = visibleCompareForecasts();
  if (
    !sheet ||
    presentation !== "compare" ||
    selectionSource !== "touch" ||
    selectedTime == null ||
    !focusedLane ||
    !compared.length
  ) {
    detailResize?.handle.classList.remove("dragging");
    detailResize = null;
    sheet?.classList.add("hidden");
    if (sheet) sheet.innerHTML = "";
    return;
  }
  const previousScroll = sheet.querySelector<HTMLElement>(".fc-detail-models")?.scrollTop ?? 0;
  const focusedId = sheet.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).id
    : "";
  const details = forecastComparisonDetails(
    compared,
    selectedTime,
    focusedLane,
    chartOptions(),
  );
  const date = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(selectedTime);
  const timeline = sharedForecastTimeline(visibleForecasts());
  sheet.innerHTML =
    `<div class="fc-detail-inner"><button type="button" class="fc-detail-resize-handle" id="forecastCompareDetailResize" aria-label="Drag or use up and down arrows to resize forecast details"></button><header><div class="fc-detail-title"><small>${deps.esc(date)}</small>` +
    `<b>${deps.esc(details.title)}</b></div><div class="fc-detail-actions">` +
    `<span class="seg fc-detail-step-group" role="group" aria-label="Forecast hour">` +
    `<button type="button" class="fc-detail-step" id="forecastCompareDetailPrev" data-detail-step="-1" aria-label="Previous hour"${selectedTime <= timeline.startMs ? " disabled" : ""}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg></button>` +
    `<button type="button" class="fc-detail-step" id="forecastCompareDetailNext" data-detail-step="1" aria-label="Next hour"${selectedTime >= timeline.endMs ? " disabled" : ""}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10 6 6 6-6 6"/></svg></button></span>` +
    `<button type="button" id="forecastCompareDetailClose" aria-label="Close forecast details"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div></header>` +
    `<div class="fc-detail-models"><table><thead><tr><th scope="col">Model</th>${details.columns.map((column) => `<th scope="col">${deps.esc(column.label)}</th>`).join("")}</tr></thead><tbody>` +
    `<tr class="fc-detail-summary"><th scope="row">Range (median)</th>${details.columns.map((column) => `<td>${deps.esc(column.summary)}</td>`).join("")}</tr>` +
    details.models
      .map(
        (row) =>
          `<tr><th scope="row"><span class="fc-detail-model-name"><i style="--model-color:${forecastModelColor(row.modelId)}"></i>` +
          `<span>${deps.esc(row.label)}</span></span></th>${row.cells.map((cell) => `<td>${deps.esc(cell)}</td>`).join("")}</tr>`,
      )
      .join("") +
    `</tbody></table></div></div>`;
  sheet.classList.remove("hidden");
  applyDetailHeight();
  const modelList = sheet.querySelector<HTMLElement>(".fc-detail-models");
  if (modelList) modelList.scrollTop = previousScroll;
  if (focusedId) {
    const focusTarget = sheet.querySelector<HTMLElement>(`#${focusedId}`);
    if (focusTarget instanceof HTMLButtonElement && focusTarget.disabled) {
      const otherId =
        focusedId === "forecastCompareDetailPrev"
          ? "forecastCompareDetailNext"
          : "forecastCompareDetailPrev";
      sheet.querySelector<HTMLElement>(`#${otherId}`)?.focus({ preventScroll: true });
    } else {
      focusTarget?.focus({ preventScroll: true });
    }
  }
}

// -- map collapse + hover-synced weather -------------------------------------- //
/** Wide layout: a full-height map pane beside the chart pane (the 1400px block in
 *  style.css); the charts then fill their panel rather than a viewport share. */
function sideBySide(): boolean {
  return !mapCollapsed && !!window.matchMedia?.("(min-width: 1400px)").matches;
}

// -- the pane divider ----------------------------------------------------------- //
function splitMax(): number {
  // Before the view is first shown it has no width yet — size the cap off the
  // viewport (minus the sidebar) so a saved width isn't clamped to the minimum.
  const view = $("forecastView");
  const w = view?.clientWidth || Math.max(0, window.innerWidth - 260);
  return Math.max(SPLIT_MIN, Math.round(w - CHART_PANE_MIN - 16));
}

/** Keep a (saved or dragged) split inside today's bounds, e.g. after a window resize. */
function clampSplit(): void {
  if (!sideBySide()) return;
  const view = $("forecastView");
  if (!view?.style.getPropertyValue("--fc-split")) return;
  const px = currentSplit();
  const max = splitMax();
  if (px > max) applySplit(max);
}

function applySplit(px: number | null): void {
  const view = $("forecastView");
  if (!view) return;
  if (px == null) view.style.removeProperty("--fc-split");
  else view.style.setProperty("--fc-split", `${Math.round(px)}px`);
  requestAnimationFrame(() => {
    map?.invalidateSize(); // Leaflet re-measures the pane
    // Publish the pane's share of the view for assistive tech (role="separator").
    const share = Math.round((currentSplit() / Math.max(1, view.clientWidth)) * 100);
    $("forecastSplitter")?.setAttribute("aria-valuenow", String(share));
  });
}

function currentSplit(): number {
  const top = $("forecastView")?.querySelector<HTMLElement>(".fc-top");
  return top?.getBoundingClientRect().width ?? SPLIT_MIN;
}

function saveSplit(px: number | null): void {
  try {
    if (px == null) localStorage.removeItem(SPLIT_KEY);
    else localStorage.setItem(SPLIT_KEY, String(Math.round(px)));
  } catch {
    /* non-fatal */
  }
}

/** Drag (or arrow-key, or double-click to reset) the divider between the map pane
 *  and the charts. The width lives in `--fc-split` on the view, so the grid in
 *  style.css does the layout; the charts re-render through their ResizeObserver. */
function initSplitter(): void {
  const bar = $("forecastSplitter");
  const view = $("forecastView");
  if (!bar || !view) return;
  try {
    const saved = Number(localStorage.getItem(SPLIT_KEY));
    if (saved >= SPLIT_MIN) applySplit(Math.min(saved, splitMax()));
  } catch {
    /* non-fatal */
  }
  let startX = 0;
  let startW = 0;
  let raf = 0;
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    startX = e.clientX;
    startW = currentSplit();
    bar.setPointerCapture(e.pointerId);
    bar.classList.add("dragging");
    view.classList.add("fc-resizing");
    e.preventDefault();
  });
  bar.addEventListener("pointermove", (e) => {
    if (!bar.classList.contains("dragging")) return;
    const px = Math.max(SPLIT_MIN, Math.min(splitMax(), startW + (e.clientX - startX)));
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      applySplit(px);
    });
  });
  const end = (): void => {
    if (!bar.classList.contains("dragging")) return;
    bar.classList.remove("dragging");
    view.classList.remove("fc-resizing");
    saveSplit(currentSplit());
  };
  bar.addEventListener("pointerup", end);
  bar.addEventListener("pointercancel", end);
  bar.addEventListener("dblclick", () => {
    applySplit(null);
    saveSplit(null);
  });
  bar.addEventListener("keydown", (e) => {
    const dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    const px = Math.max(SPLIT_MIN, Math.min(splitMax(), currentSplit() + dir * SPLIT_STEP));
    applySplit(px);
    saveSplit(px);
    e.preventDefault();
  });
}

function applyMapCollapsed(): void {
  $("forecastView")?.querySelector(".fc-top")?.classList.toggle("collapsed", mapCollapsed);
  if (!mapCollapsed) requestAnimationFrame(() => map?.invalidateSize());
}

function setMapCollapsed(collapsed: boolean): void {
  mapCollapsed = collapsed;
  try {
    localStorage.setItem(MAP_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* non-fatal */
  }
  if (collapsed) {
    locationPickerOpen = false;
    searchOpen = false;
    renderToolbar();
    renderSearchResults();
  }
  applyMapCollapsed();
  renderCharts(); // the combined chart grows into the freed room
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Circular mean of "from" directions (degrees), null when none. */
function meanDirection(degs: number[]): number | null {
  if (!degs.length) return null;
  let x = 0;
  let y = 0;
  for (const d of degs) {
    x += Math.cos((d * Math.PI) / 180);
    y += Math.sin((d * Math.PI) / 180);
  }
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** The hour the map mirrors: the hovered/picked one, else the chart's marker
 *  (the current hour, or a past day's start), so the map is never blank. */
function mapWeatherTime(): number {
  return selectedTime ?? markerHour();
}

/** The consensus weather at an hour across the shown models. */
function weatherAt(time: number): WeatherSnapshot | null {
  const shown = presentation === "compare" ? visibleCompareForecasts() : visibleForecasts();
  const speeds: number[] = [];
  const dirs: number[] = [];
  const rains: number[] = [];
  const clouds: number[] = [];
  for (const item of shown) {
    const i = item.times.indexOf(time);
    if (i < 0) continue;
    const sp = item.windSpeedKmh[i];
    const di = item.windDirectionDeg[i];
    const ra = item.precipitationMm[i];
    const cl = item.cloudCoverPct[i];
    if (sp != null) speeds.push(sp);
    if (di != null) dirs.push(di);
    if (ra != null) rains.push(ra);
    if (cl != null) clouds.push(cl);
  }
  const speedKmh = median(speeds);
  const fromDeg = meanDirection(dirs);
  if (speedKmh == null || fromDeg == null) return null;
  const shownSpeed = convertWindSpeed(speedKmh, speedUnit);
  return {
    fromDeg,
    speedKmh,
    rainMm: median(rains) ?? 0,
    cloudPct: median(clouds) ?? 0,
    speedLabel: `${shownSpeed >= 10 ? Math.round(shownSpeed) : shownSpeed.toFixed(1)} ${speedUnitLabel(speedUnit)}`,
  };
}

/** One readout fragment for the mirrored hour — the strip (map hidden) and the
 *  map's corner pill (map shown) render the same thing. */
function weatherReadoutHtml(snap: WeatherSnapshot, time: number): string {
  const when =
    selectedTime == null && !atDay
      ? "Now"
      : new Intl.DateTimeFormat(undefined, {
          timeZone: zone,
          weekday: "short",
          // A weekday alone is ambiguous once the window is a past day.
          ...(atDay ? { day: "numeric", month: "short" } : {}),
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(time);
  const travel = ((snap.fromDeg + 180) % 360).toFixed(0);
  return (
    (when ? `<span class="fc-when">${deps.esc(when)}</span>` : "") +
    `<svg viewBox="0 0 24 24" style="transform:rotate(${travel}deg)" aria-hidden="true">` +
    `<path d="M12 20V4M6 10l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" ` +
    `stroke-linecap="round" stroke-linejoin="round"/></svg>` +
    `<b>${deps.esc(snap.speedLabel)}</b> from ${compassFrom(snap.fromDeg)}` +
    (snap.rainMm > 0 ? ` · ${snap.rainMm.toFixed(1)} mm` : "")
  );
}

/** Mirror the hovered hour (else now / the past day's start) on the map (effects
 *  overlay + corner pill) and in the strip. No marker at the point: the streaks
 *  already show the direction, and a marker would sit exactly on the spot the
 *  user picked. */
function syncMapWeather(): void {
  const time = mapWeatherTime();
  const snap = weatherAt(time);
  const html = snap ? weatherReadoutHtml(snap, time) : "";
  const strip = $("forecastStripWind");
  if (strip) strip.innerHTML = html;
  const pill = $("forecastWeatherPill");
  if (pill) {
    pill.innerHTML = html;
    pill.classList.toggle("hidden", !snap || mapCollapsed);
  }
  fx.set(map && point && !mapCollapsed ? snap : null);
}

function renderReadout(): void {
  syncMapWeather();
  const host = $("forecastReadout");
  if (!host) return;
  const shown = presentation === "compare" ? visibleCompareForecasts() : visibleForecasts();
  renderCompareDetailSheet();
  if (!metrics.length) {
    host.textContent = "Choose one or more displayed variables.";
    return;
  }
  if (presentation === "textual") {
    const selectedItem = selectedTableModel
      ? shown.find((item) => item.modelId === selectedTableModel)
      : null;
    if (selectedItem) {
      const model = modelFor(selectedItem.modelId);
      const cadence = model.nativeHours === 1 ? "hourly" : `${model.nativeHours}-hour`;
      host.innerHTML =
        `<b>${deps.esc(`${model.provider} · ${model.label}`)}</b>` +
        `<span>${deps.esc(`${model.resolution} grid · ${cadence} native data · ${model.horizonDays}-day horizon${forecastIsStale(selectedItem) ? " · stale" : ""}`)}</span>`;
      return;
    }
    selectedTableModel = null;
    const guidance = canHover()
      ? "Pick a measure above, then read down the hours — tinted cells are the windy, wet or warm ones; click a row to pin it."
      : "Pick a measure above, then read down the hours — tinted cells are the windy, wet or warm ones; tap a row to pin it.";
    if (selectedTime == null || selectionSource === "hover") {
      host.textContent = guidance;
      return;
    }
    const date = new Intl.DateTimeFormat(undefined, {
      timeZone: zone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(selectedTime);
    const options = chartOptions();
    const announcement = shown
      .map((item) => {
        const model = modelFor(item.modelId);
        const index = item.times.indexOf(selectedTime!);
        const values =
          index < 0 || !hasForecastValueAt(item, index, options.metrics)
            ? ["No forecast for this hour"]
            : Object.values(forecastLaneReadouts(item, index, options));
        return `${model.provider} ${model.label}: ${values.join("; ")}`;
      })
      .join(". ");
    host.innerHTML =
      `<b>${deps.esc(date)}</b><span>Showing ${deps.esc(tableMetricLabel(activeTableMetric()))} across models; choose another measure above or use ←/→ to step through hours.</span>` +
      `<span class="fc-a11y-values">${deps.esc(announcement)}</span>`;
    return;
  }
  if (presentation === "compare" && selectionSource === "touch") {
    host.textContent =
      compareStyle === "consensus"
        ? "Consensus shows the median and model range; tap the chart for details."
        : "All model lines are visible; tap the chart for details.";
    return;
  }
  if (selectedTime == null || !shown.length) {
    renderCompareLegendValues(null);
    host.textContent =
      presentation === "compare"
        ? canHover()
          ? compareStyle === "consensus"
            ? "Consensus shows the median and min–max band; hover a model above to reveal its line."
            : "All model lines are visible; hover a model above to emphasize it."
          : compareStyle === "consensus"
            ? "Consensus shows the median and model range; tap the chart for details."
            : "All model lines are visible; tap the chart for details."
        : "Hover a chart or use ←/→ while the chart stack is focused; values appear beside the cursor in every model row.";
    return;
  }
  const at = selectedTime;
  const date = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
  const options = chartOptions();
  const announcement = shown
    .map((item) => {
      const model = modelFor(item.modelId);
      const index = item.times.indexOf(at);
      const values =
        index < 0 || !hasForecastValueAt(item, index, options.metrics)
          ? ["No forecast for this hour"]
          : Object.values(forecastLaneReadouts(item, index, options));
      return `${model.provider} ${model.label}: ${values.join("; ")}`;
    })
    .join(". ");
  if (presentation === "compare" && focusedLane) {
    const compared = visibleCompareForecasts();
    const details = compared.length
      ? forecastComparisonDetails(compared, at, focusedLane, options)
      : null;
    const summary = details?.summary
      ? details.columns
          .map(
            (c) =>
              `<span class="fc-ro-col"><small>${deps.esc(c.label)}</small><b>${deps.esc(c.summary)}</b></span>`,
          )
          .join("")
      : "";
    host.innerHTML =
      `<b>${deps.esc(date)}</b>` +
      (details?.summary
        ? `<span class="fc-ro-lane">${deps.esc(details.title)}</span>${summary}<span class="fc-ro-hint">range (median) · each model's figures sit beside its name above</span>`
        : `<span>No forecast for this hour.</span>`) +
      `<span class="fc-a11y-values">${deps.esc(announcement)}</span>`;
    renderCompareLegendValues(details);
    return;
  }
  host.innerHTML =
    `<b>${deps.esc(date)}</b><span>${presentation === "compare" ? "The focused band shows model spread and median." : "Values are labelled at the cursor in every model row."}</span>` +
    `<span class="fc-a11y-values">${deps.esc(announcement)}</span>`;
}

/** The hovered hour's figures, written beside each model in the legend above the
 *  chart (null clears them) — so the chart itself stays uncovered. */
function renderCompareLegendValues(details: ForecastComparisonDetails | null): void {
  const legend = $("forecastCompareLegend");
  if (!legend) return;
  const byModel = new Map(details?.models.map((row) => [row.modelId, row]) ?? []);
  legend.classList.toggle("has-values", !!details?.summary);
  // The value slot is always in the markup (empty = invisible) so showing figures
  // never reflows the legend — a chart that shifts under the pointer loses the hover.
  for (const btn of legend.querySelectorAll<HTMLElement>("[data-compare-model]")) {
    const row = byModel.get(btn.dataset.compareModel ?? "");
    const em = btn.querySelector<HTMLElement>(".fc-track-val");
    if (!em) continue;
    const text =
      !row || !details?.summary ? "" : row.value === "No data" ? "—" : row.cells.join(" · ");
    if (em.textContent !== text) em.textContent = text;
  }
}

function updateChartSelection(event: PointerEvent, source: "hover" | "touch"): void {
  const cell = (event.target as HTMLElement).closest<HTMLElement>("[data-time]");
  if (cell?.dataset.time) {
    if (source === "touch") return;
    focusedLane = null;
    const nextTime = Number(cell.dataset.time);
    if (selectedTime === nextTime && selectionSource === source) return;
    selectedTime = nextTime;
    selectionSource = source;
    updateTableSelection();
    renderReadout();
    return;
  }
  const canvas = (event.target as HTMLElement).closest("canvas") as HTMLCanvasElement | null;
  if (!canvas) {
    if (focusedLane) {
      focusedLane = null;
      redrawCharts();
    }
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const shown = visibleForecasts();
  if (!shown.length) return;
  const nextTime = hourTimeAtX(
    event.clientX - rect.left,
    rect.width,
    sharedForecastTimeline(shown),
  );
  const scaledLane = forecastLaneAtY(
    event.clientY - rect.top,
    new Set(metrics),
    presentation === "compare" ? rect.height : undefined,
  );
  if (source === "touch" && !scaledLane) return;
  if (selectedTime === nextTime && focusedLane === scaledLane && selectionSource === source)
    return;
  selectedTime = nextTime;
  focusedLane = scaledLane;
  selectionSource = source;
  redrawCharts();
  renderReadout();
}

function onChartPointerMove(event: PointerEvent): void {
  if (event.pointerType === "mouse") {
    if (canHover()) updateChartSelection(event, "hover");
    return;
  }
  if (!touchChartGesture || touchChartGesture.pointerId !== event.pointerId) return;
  if (
    Math.hypot(
      event.clientX - touchChartGesture.startX,
      event.clientY - touchChartGesture.startY,
    ) > TOUCH_TAP_SLOP
  )
    touchChartGesture.moved = true;
}

function onChartPointerDown(event: PointerEvent): void {
  if (event.pointerType === "mouse" || presentation === "textual") return;
  if (!(event.target as HTMLElement).closest("canvas")) return;
  touchChartGesture = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
  };
}

function onChartPointerUp(event: PointerEvent): void {
  if (!touchChartGesture || touchChartGesture.pointerId !== event.pointerId) return;
  const gesture = touchChartGesture;
  touchChartGesture = null;
  if (gesture.moved) return;
  updateChartSelection(event, "touch");
}

function cancelTouchChartGesture(): void {
  touchChartGesture = null;
}

function onChartKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && selectionSource === "touch") {
    clearChartSelection();
    redrawCharts();
    renderReadout();
    event.preventDefault();
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const shown = visibleForecasts();
  if (!shown.length) return;
  const timeline = sharedForecastTimeline(shown);
  const step = event.key === "ArrowRight" ? 3_600_000 : -3_600_000;
  const initial =
    presentation === "textual" || presentation === "compare"
      ? Math.max(timeline.startMs, Math.min(timeline.endMs, markerHour()))
      : timeline.startMs;
  selectedTableModel = null;
  selectedTime = Math.max(
    timeline.startMs,
    Math.min(timeline.endMs, (selectedTime ?? initial) + step),
  );
  selectionSource = "keyboard";
  event.preventDefault();
  redrawCharts();
  renderReadout();
}

function onSearchInput(event: Event): void {
  const value = (event.target as HTMLInputElement).value.trim();
  searchOpen = true;
  if (searchTimer) clearTimeout(searchTimer);
  searchAbort?.abort();
  searchResults = [];
  searching = value.length >= 2;
  renderSearchResults();
  if (value.length < 2) {
    return;
  }
  searchTimer = setTimeout(() => void runSearch(value), 320);
}

async function runSearch(query: string): Promise<void> {
  if (!store) store = await deps.ensureStore();
  const cached = await store.getGeocode(query);
  if (cached) {
    if (($("forecastSearch") as HTMLInputElement | null)?.value.trim() !== query) return;
    searchResults = cached;
    searching = false;
    renderSearchResults();
    return;
  }
  searchAbort = new AbortController();
  try {
    const results = await deps.provider.searchLocations(query, searchAbort.signal);
    if (($("forecastSearch") as HTMLInputElement | null)?.value.trim() !== query) return;
    searchResults = results;
    searching = false;
    await store.putGeocode(query, results);
    renderSearchResults();
  } catch (error) {
    if ((error as Error).name !== "AbortError") {
      searching = false;
      renderSearchResults();
      deps.toast("Location search failed.", true);
    }
  }
}

function renderSearchResults(): void {
  const host = $("forecastSearchResults");
  if (!host) return;
  if (!searchOpen) {
    host.classList.add("hidden");
    return;
  }
  const query = ($("forecastSearch") as HTMLInputElement | null)?.value.trim() ?? "";
  if (query.length >= 2) {
    host.innerHTML = searching
      ? `<div class="fc-search-message">Searching…</div>`
      : searchResults.length
        ? `<div class="fc-search-section"><b>Results</b>${searchResults
            .map(
              (result, index) =>
                `<button type="button" role="option" data-search-index="${index}"><span>${deps.esc(result.label)}</span></button>`,
            )
            .join("")}</div>`
        : `<div class="fc-search-message">No matching locations.</div>`;
  } else {
    const prefs = store?.prefs();
    const favorites = prefs?.favorites ?? [];
    const recent = (prefs?.recent ?? []).filter((item) => !store?.isFavorite(item));
    const placeButton = (item: ForecastPoint, recentPlace: boolean) =>
      `<button type="button" role="option" data-place="1" ${recentPlace ? 'data-recent="1"' : ""} ` +
      `data-lat="${item.lat}" data-lon="${item.lon}" data-place-id="${deps.esc(item.placeId ?? "")}" ` +
      `data-label="${deps.esc(item.label)}">` +
      `<span>${deps.esc(item.label)}</span><small>${recentPlace ? "Recent" : "Pinned ★"}</small></button>`;
    host.innerHTML =
      (favorites.length
        ? `<div class="fc-search-section"><b>Pinned</b>${favorites.map((item) => placeButton(item, false)).join("")}</div>`
        : "") +
        (recent.length
          ? `<div class="fc-search-section"><b>Recent</b>${recent.map((item) => placeButton(item, true)).join("")}</div>`
          : "") || `<div class="fc-search-message">Start typing a place or postcode.</div>`;
  }
  host.classList.remove("hidden");
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    locationPickerOpen = false;
    searchOpen = false;
    renderToolbar();
    renderSearchResults();
    $("forecastSearchToggle")?.focus();
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    $("forecastSearchResults")?.querySelector<HTMLButtonElement>("button")?.focus();
  }
}

function onSearchResultsKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    locationPickerOpen = false;
    searchOpen = false;
    renderToolbar();
    renderSearchResults();
    $("forecastSearchToggle")?.focus();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const buttons = [
    ...$("forecastSearchResults")!.querySelectorAll<HTMLButtonElement>("button"),
  ];
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === "ArrowDown" ? current + 1 : current - 1;
  event.preventDefault();
  if (next < 0) $("forecastSearch")?.focus();
  else buttons[Math.min(next, buttons.length - 1)]?.focus();
}

function pointFromButton(button: HTMLElement): ForecastPoint | null {
  const lat = Number(button.dataset.lat);
  const lon = Number(button.dataset.lon);
  return Number.isFinite(lat) && Number.isFinite(lon)
    ? {
        ...rawPoint(lat, lon, button.dataset.label || undefined),
        ...(button.dataset.placeId ? { placeId: button.dataset.placeId } : {}),
      }
    : null;
}

function isGenericPointName(value: ForecastPoint): boolean {
  return (
    value.label === `${formatCoord(value.lat)}, ${formatCoord(value.lon)}` ||
    value.label === "My location"
  );
}

function beginRename(mode: "new" | "existing"): void {
  if (!point) return;
  renameMode = mode;
  renderToolbar();
  requestAnimationFrame(() => {
    const input = $("forecastRenameInput") as HTMLInputElement | null;
    if (!input || !point) return;
    input.value = mode === "new" && isGenericPointName(point) ? "" : point.label;
    input.focus();
    input.select();
  });
}

function cancelRename(): void {
  renameMode = null;
  renderToolbar();
  $("forecastPin")?.focus();
}

async function onRenameSubmit(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!point || !store || !renameMode) return;
  const input = $("forecastRenameInput") as HTMLInputElement | null;
  const label = input?.value.trim() ?? "";
  if (!label) {
    input?.focus();
    return;
  }
  const renamed = { ...point, label };
  if (renameMode === "new") {
    await store.toggleFavorite(renamed);
    await store.setPrefs({ lastPoint: renamed });
  } else {
    await store.renameFavorite(point, label);
  }
  point = renamed;
  renameMode = null;
  renderAll();
  $("forecastRename")?.focus();
}

function saveCompareTrackVisibility(): void {
  void store?.setPrefs({ hiddenCompareModels: [...hiddenCompareModels] });
  renderDisplayOptions();
  renderCharts();
}

function toggleCompareTrack(modelId: string): void {
  if (hiddenCompareModels.has(modelId)) hiddenCompareModels.delete(modelId);
  else hiddenCompareModels.add(modelId);
  hoveredCompareModel = null;
  saveCompareTrackVisibility();
}

function onCompareLegendOver(event: PointerEvent): void {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "[data-compare-model]",
  );
  if (!button?.dataset.compareModel || hiddenCompareModels.has(button.dataset.compareModel))
    return;
  if (hoveredCompareModel === button.dataset.compareModel) return;
  hoveredCompareModel = button.dataset.compareModel;
  button.classList.add("focused");
  redrawCharts();
}

function onCompareLegendOut(event: PointerEvent): void {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "[data-compare-model]",
  );
  if (!button || button.contains(event.relatedTarget as Node | null)) return;
  button.classList.remove("focused");
  if (hoveredCompareModel !== button.dataset.compareModel) return;
  hoveredCompareModel = null;
  redrawCharts();
}

function onCompareLegendDoubleClick(event: MouseEvent): void {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "[data-compare-model]",
  );
  const modelId = button?.dataset.compareModel;
  if (!modelId) return;
  event.preventDefault();
  if (compareTrackClickTimer) clearTimeout(compareTrackClickTimer);
  compareTrackClickTimer = null;
  hiddenCompareModels = new Set(
    visibleForecasts().flatMap((item) => (item.modelId === modelId ? [] : [item.modelId])),
  );
  hoveredCompareModel = modelId;
  saveCompareTrackVisibility();
}

function onClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  const tableCell = target.closest<HTMLElement>("[data-time]");
  if (presentation === "textual" && tableCell?.dataset.time) {
    selectedTime = Number(tableCell.dataset.time);
    selectedTableModel = null;
    focusedLane = null;
    selectionSource = "touch";
    updateTableSelection();
    renderReadout();
    return;
  }
  const button = target.closest<HTMLButtonElement>("button");
  if (!button) return;
  if (button.dataset.tableModel) {
    selectedTableModel =
      selectedTableModel === button.dataset.tableModel ? null : button.dataset.tableModel;
    document.querySelectorAll<HTMLButtonElement>("[data-table-model]").forEach((item) => {
      const selected = item.dataset.tableModel === selectedTableModel;
      const model = modelFor(item.dataset.tableModel!);
      item.setAttribute("aria-pressed", String(selected));
      item.setAttribute(
        "aria-label",
        `${selected ? "Hide" : "Show"} details for ${model.provider} ${model.label}`,
      );
    });
    renderReadout();
    return;
  }
  if (button.id === "forecastSettingsOpen") {
    setForecastSettingsOpen(true);
    return;
  }
  if (button.id === "forecastSettingsClose") {
    setForecastSettingsOpen(false);
    return;
  }
  if (button.dataset.when === "now") {
    closeDatePicker();
    setAtDay(null);
    return;
  }
  if (button.dataset.when === "date") {
    openWhenPicker(button);
    return;
  }
  if (button.dataset.days) {
    days = Number(button.dataset.days) as typeof days;
    clearChartSelection();
    void store?.setPrefs({ days });
    renderToolbar();
    void refreshForecast(false);
    return;
  }
  if (button.dataset.speedUnit) {
    speedUnit = button.dataset.speedUnit as ForecastSpeedUnit;
    void store?.setPrefs({ speedUnit });
    renderAll();
    return;
  }
  if (button.dataset.presentation) {
    presentation = button.dataset.presentation as ForecastPresentation;
    clearChartSelection();
    hoveredCompareModel = null;
    void store?.setPrefs({ presentation });
    renderAll();
    return;
  }
  if (button.dataset.tableMetric) {
    tableMetric = button.dataset.tableMetric as ForecastMetric;
    void store?.setPrefs({ tableMetric });
    renderDisplayOptions();
    renderCharts();
    return;
  }
  if (button.id === "forecastRefresh") return void refreshForecast(true);
  if (button.dataset.detailStep === "-1" || button.dataset.detailStep === "1") {
    stepCompareDetailHour(Number(button.dataset.detailStep) as -1 | 1);
    return;
  }
  if (button.id === "forecastCompareDetailClose") {
    clearChartSelection();
    redrawCharts();
    renderReadout();
    $("forecastCharts")?.focus({ preventScroll: true });
    return;
  }
  if (button.dataset.modelGroup) {
    const allIds = deps.provider.models.map((model) => model.id);
    const groupIds = deps.provider.models
      .filter((model) => model.provider === button.dataset.modelGroup)
      .map((model) => model.id);
    selectedModels = toggleModelGroupSelection(allIds, groupIds, candidateIds());
    void store?.setPrefs({ selectedModels });
    renderModelPicker();
    void refreshForecast(false);
    return;
  }
  if (button.id === "forecastMapHide" || button.id === "forecastMapShow") {
    setMapCollapsed(button.id === "forecastMapHide");
    return;
  }
  if (button.id === "forecastSearchToggle" || button.id === "forecastStripSearch") {
    locationPickerOpen = !locationPickerOpen;
    searchOpen = locationPickerOpen;
    renderToolbar();
    renderSearchResults();
    if (locationPickerOpen) requestAnimationFrame(() => $("forecastSearch")?.focus());
    return;
  }
  if (button.id === "forecastSearchClose") {
    locationPickerOpen = false;
    searchOpen = false;
    renderToolbar();
    renderSearchResults();
    $("forecastSearchToggle")?.focus();
    return;
  }
  if (button.id === "forecastModelsRecommended") {
    selectedModels = null;
    void store?.setPrefs({ selectedModels });
    renderModelPicker();
    void refreshForecast(false);
    return;
  }
  if (button.id === "forecastModelsReset") {
    selectedModels = deps.provider.models.map((model) => model.id);
    void store?.setPrefs({ selectedModels });
    renderModelPicker();
    void refreshForecast(false);
    return;
  }
  if (button.id === "forecastModelsClear") {
    selectedModels = [];
    void store?.setPrefs({ selectedModels });
    renderModelPicker();
    void refreshForecast(false);
    return;
  }
  if (button.dataset.compareStyle) {
    compareStyle = button.dataset.compareStyle as ForecastCompareStyle;
    hoveredCompareModel = null;
    void store?.setPrefs({ compareStyle });
    renderDisplayOptions();
    redrawCharts();
    renderReadout();
    return;
  }
  if (button.dataset.compareModel) {
    const modelId = button.dataset.compareModel;
    if (compareTrackClickTimer) clearTimeout(compareTrackClickTimer);
    compareTrackClickTimer = setTimeout(() => {
      compareTrackClickTimer = null;
      toggleCompareTrack(modelId);
    }, 320);
    return;
  }
  if (button.id === "forecastCompareShowAll") {
    hiddenCompareModels.clear();
    hoveredCompareModel = null;
    saveCompareTrackVisibility();
    return;
  }
  if (button.id === "forecastRename") {
    beginRename("existing");
    return;
  }
  if (button.id === "forecastRenameCancel") {
    cancelRename();
    return;
  }
  if (button.id === "forecastPin" && point && store) {
    if (!store.isFavorite(point) && isGenericPointName(point)) {
      beginRename("new");
      return;
    }
    renameMode = null;
    void store.toggleFavorite(point).then(() => renderAll());
    return;
  }
  if (button.id === "forecastLocate") {
    if (locating) return;
    if (!("geolocation" in navigator)) {
      deps.toast("This browser can't share your location.", true);
      return;
    }
    const token = ++locateToken;
    locationPickerOpen = false;
    searchOpen = false;
    locating = true;
    renderToolbar();
    renderSearchResults();
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (token !== locateToken) return;
        locating = false;
        renderToolbar();
        void choosePoint(
          rawPoint(position.coords.latitude, position.coords.longitude, "My location"),
          true,
          false,
        );
      },
      () => {
        if (token !== locateToken) return;
        locating = false;
        renderToolbar();
        deps.toast("Could not get your location.", true);
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 },
    );
    return;
  }
  if (button.dataset.searchIndex) {
    const result = searchResults[Number(button.dataset.searchIndex)];
    if (result) {
      searchResults = [];
      locationPickerOpen = false;
      searchOpen = false;
      renderSearchResults();
      void choosePoint(result, true, true);
    }
    return;
  }
  if (button.dataset.place) {
    const next = pointFromButton(button);
    if (next) {
      locationPickerOpen = false;
      searchOpen = false;
      renderSearchResults();
      void choosePoint(next, true, !!button.dataset.recent);
    }
  }
}

function onChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  if (input.dataset.forecastMetric) {
    metrics = [
      ...document.querySelectorAll<HTMLInputElement>(
        "#forecastMetricList input[data-forecast-metric]:checked",
      ),
    ].map((item) => item.dataset.forecastMetric as ForecastMetric);
    const tableOptions = tableMetricOptions();
    if (!tableOptions.includes(tableMetric) && tableOptions[0]) tableMetric = tableOptions[0];
    clearChartSelection();
    void store?.setPrefs({ metrics, tableMetric });
    renderAll();
    return;
  }
  if (!input.dataset.model) return;
  const checked = [
    ...document.querySelectorAll<HTMLInputElement>(
      "#forecastModelsList input[data-model]:checked",
    ),
  ].map((item) => item.dataset.model!);
  selectedModels = checked;
  void store?.setPrefs({ selectedModels });
  renderModelPicker();
  void refreshForecast(false);
}
