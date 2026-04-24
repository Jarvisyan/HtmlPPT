const app = document.getElementById("app");
const MATHJAX_SOURCES = [
  "/web/vendor/mathjax/tex-svg.js",
  "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-svg.js",
];
const AUTOSAVE_DELAY_MS = 900;
const PRESENTATION_TOOLS = ["cursor", "laser", "pen"];

const MODULE_TEMPLATES = [
  {
    id: "image_text",
    label: "图文页",
    layoutType: "image_text",
    visualKind: "image_placeholder",
    navTitle: "图文页",
    title: "这一页只讲一个结论",
    question: "这张图要支撑哪个判断？",
    takeaway: "先写最重要的一句话：这张图说明什么，以及它为什么值得放进汇报。",
    body: [
      { type: "paragraph", content: "要点一：图里最关键的变化或对比。" },
      { type: "paragraph", content: "要点二：这个变化对当前工作意味着什么。" },
    ],
    briefPoints: ["图中最关键的现象", "这个现象支持的结论"],
    placeholder: "双击上传图片，或在右侧删除图框",
    withVisual: true,
  },
  {
    id: "text_points",
    label: "纯文字要点页",
    layoutType: "text_points",
    visualKind: "none",
    navTitle: "要点页",
    title: "这一页只讲两三个要点",
    question: "这一页希望听众记住什么？",
    takeaway: "先写一句总判断，再用下面两条要点解释。不要把讲稿全塞进页面。",
    body: [
      { type: "paragraph", content: "要点一：最重要的事实、结果或判断。" },
      { type: "paragraph", content: "要点二：下一步动作或需要讨论的问题。" },
    ],
    briefPoints: ["第一句话：核心判断", "第二句话：证据或行动"],
    placeholder: "",
    withVisual: false,
  },
];

const state = {
  page: document.body.dataset.page,
  reportsIndex: null,
  reportId: null,
  report: null,
  activeModuleId: null,
  activeVisualId: null,
  editorRefs: null,
  addMenuOpen: false,
  isDirty: false,
  lastSavedReport: null,
  previousSavedReport: null,
  autosaveTimer: null,
  autosaveInFlight: false,
  autosaveQueued: false,
  editorSessionNonce: 0,
  pasteBound: false,
  mathJaxLoadError: null,
  mathJaxPromise: null,
  mathJaxSource: null,
  mathRenderNonce: 0,
  presentation: {
    active: false,
    moduleId: null,
    tool: "laser",
    refs: null,
    strokesByModule: new Map(),
    currentStroke: null,
    resizeRaf: null,
    fullscreenRequested: false,
    returnScrollY: 0,
    zoom: null,
    zoomTouched: false,
    toolbarHideTimer: null,
    toolbarHover: false,
  },
};

document.addEventListener("DOMContentLoaded", () => {
  init().catch((error) => {
    console.error(error);
    renderError(error);
  });
});

window.addEventListener("beforeunload", (event) => {
  if (state.page !== "editor") return;
  if (!state.isDirty && !state.autosaveInFlight) return;
  event.preventDefault();
  event.returnValue = "";
});

document.addEventListener("fullscreenchange", handlePresentationFullscreenChange);
document.addEventListener("keydown", handlePresentationKeydown);
document.addEventListener("click", handlePresentationDocumentClick);
document.addEventListener("pointermove", handlePresentationPointerMove);
document.addEventListener("pointerleave", hidePresentationLaser);
window.addEventListener("resize", schedulePresentationCanvasResize);

async function init() {
  void ensureMathJax();
  state.reportsIndex = await loadReportsIndex();
  state.reportId = getInitialReportId();
  state.report = await loadCurrentReport();
  state.activeModuleId = getInitialModuleId();
  resetEditorSaveState(state.report);
  if (state.page === "editor") {
    initEditor();
    return;
  }
  renderViewer();
}

async function loadReportsIndex() {
  try {
    return await apiGet("/api/reports");
  } catch (error) {
    console.warn("Report index unavailable; falling back to single-report mode.", error);
    const report = await apiGet("/api/report");
    const meta = report.meta || {};
    const reportId = meta.report_id || "default_report";
    return {
      version: 1,
      default_report_id: reportId,
      legacy_single_report: true,
      reports: [
        {
          id: reportId,
          title: meta.title || "当前汇报",
          subtitle: meta.subtitle || "",
          file: "report.json",
        },
      ],
    };
  }
}

function getInitialReportId() {
  const requested = new URLSearchParams(window.location.search).get("report");
  const reports = getReportEntries();
  if (requested && reports.some((entry) => entry.id === requested)) {
    return requested;
  }
  return state.reportsIndex?.default_report_id || reports[0]?.id || "";
}

function getInitialModuleId() {
  const requested = new URLSearchParams(window.location.search).get("module");
  return pickModuleId(requested);
}

function pickModuleId(preferredId = null) {
  const modules = state.report.modules || [];
  if (preferredId && modules.some((module) => module.id === preferredId)) {
    return preferredId;
  }
  return modules[0]?.id ?? null;
}

function getReportEntries() {
  return Array.isArray(state.reportsIndex?.reports) ? state.reportsIndex.reports : [];
}

function getActiveReportEntry() {
  return getReportEntries().find((entry) => entry.id === state.reportId) || null;
}

function reportApiUrl() {
  return buildScopedUrl("/api/report");
}

function buildScopedUrl(pathname, params = {}) {
  const query = new URLSearchParams();
  if (state.reportId) {
    query.set("report", state.reportId);
  }
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, value);
    }
  });
  const queryText = query.toString();
  return `${pathname}${queryText ? `?${queryText}` : ""}`;
}

function buildViewerUrl() {
  return buildScopedUrl("/");
}

function buildEditorUrl(moduleId) {
  return buildScopedUrl("/editor", { module: moduleId });
}

async function loadCurrentReport() {
  return apiGet(reportApiUrl());
}

async function apiGet(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function apiPost(url, payload) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed: ${response.status}`);
  }
  return data;
}

function sleep(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function cloneData(value) {
  return value ? JSON.parse(JSON.stringify(value)) : value;
}

function reportsEqual(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function resetEditorSaveState(report) {
  cancelAutoSaveTimer();
  state.editorSessionNonce += 1;
  state.isDirty = false;
  state.lastSavedReport = cloneData(report);
  state.previousSavedReport = null;
  state.autosaveInFlight = false;
  state.autosaveQueued = false;
  updateRollbackButtonState();
}

function cancelAutoSaveTimer() {
  if (state.autosaveTimer) {
    window.clearTimeout(state.autosaveTimer);
    state.autosaveTimer = null;
  }
  state.autosaveQueued = false;
}

function invalidateEditorSaveSession() {
  cancelAutoSaveTimer();
  state.editorSessionNonce += 1;
  state.autosaveInFlight = false;
}

function scheduleAutoSave(delay = AUTOSAVE_DELAY_MS) {
  if (state.page !== "editor") return;
  cancelAutoSaveTimer();
  state.autosaveTimer = window.setTimeout(() => {
    void flushAutoSave();
  }, delay);
}

async function waitForAutosaveIdle(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.autosaveTimer && !state.autosaveInFlight) {
      await flushAutoSave();
      continue;
    }
    if (!state.autosaveTimer && !state.autosaveInFlight) {
      return true;
    }
    await sleep(120);
  }
  return false;
}

async function settleEditorBeforeRename(statusNode) {
  if (state.page !== "editor") return true;
  if (!state.isDirty && !state.autosaveInFlight && !state.autosaveTimer) {
    return true;
  }

  if (statusNode) {
    statusNode.textContent = "正在先自动保存当前修改...";
  }
  setStatus("正在先自动保存当前修改...");

  if (state.autosaveTimer && !state.autosaveInFlight) {
    await flushAutoSave();
  }

  const idle = await waitForAutosaveIdle();
  if (!idle) {
    if (statusNode) {
      statusNode.textContent = "自动保存还没完成，请稍后再试。";
    }
    setStatus("自动保存还没完成，请稍后再试");
    return false;
  }
  if (state.isDirty) {
    if (statusNode) {
      statusNode.textContent = "自动保存失败，请先处理当前修改后再重命名。";
    }
    setStatus("自动保存失败，请先处理当前修改后再重命名");
    return false;
  }
  return true;
}

function hasPreviousSavedVersion() {
  return Boolean(state.previousSavedReport) && !reportsEqual(state.previousSavedReport, state.lastSavedReport);
}

function getRollbackMode() {
  if (state.isDirty && state.lastSavedReport) {
    return "discard-pending";
  }
  if (hasPreviousSavedVersion()) {
    return "saved-history";
  }
  return null;
}

function updateRollbackButtonState() {
  const button = state.editorRefs?.rollbackButton;
  if (!button) return;

  const mode = getRollbackMode();
  button.disabled = !mode;
  if (mode === "discard-pending") {
    button.title = "回到最近一次已自动保存的版本";
    return;
  }
  if (mode === "saved-history") {
    button.title = "回到上一次自动保存前的版本";
    return;
  }
  button.title = "当前没有可回退的版本";
}

function formatDirtyStatus(text) {
  const raw = String(text || "内容已修改")
    .replace(/[，；、,;]?\s*记得保存/g, "")
    .replace(/。$/, "")
    .trim();
  return `${raw || "内容已修改"}，正在自动保存`;
}

function renderError(error) {
  app.innerHTML = "";
  app.className = "app-shell";
  const card = el("div", "empty-state");
  card.innerHTML = `<strong>页面加载失败</strong><p>${escapeHtml(error.message || String(error))}</p>`;
  app.append(card);
}

function renderViewer() {
  app.innerHTML = "";
  app.className = "app-shell";

  const topbar = buildTopbar({
    title: state.report.meta.title,
    subtitle: state.report.meta.subtitle,
    actions: [
      renderReportSwitcher(),
      button("汇报模式", "btn", () => {
        void enterPresentationMode();
      }),
      renderCreateReportButton(),
      renderDeleteReportButton(),
      button("重新加载", "btn-ghost", async () => {
        state.report = await loadCurrentReport();
        renderViewer();
      }),
    ],
  });
  bindReportTitleEdit(topbar);
  app.append(topbar);

  const shell = el("div", "viewer-shell");
  const nav = el("aside", "viewer-nav");
  nav.append(el("h2", null, "模块导航"));
  state.report.modules.forEach((module) => {
    const anchor = document.createElement("a");
    anchor.href = `#${module.id}`;
    anchor.textContent = `${module.label} · ${module.nav_title}`;
    nav.append(anchor);
  });

  const content = el("main", "viewer-content");
  state.report.modules.forEach((module) => {
    const slot = el("div", "presentation-slide-slot");
    slot.append(renderModuleSection(module, { editable: false, detailsOpen: false }));
    content.append(slot);
  });

  shell.append(nav, content);
  app.append(shell);
  queueMathTypeset();
}

async function enterPresentationMode(preferredModuleId = null) {
  if (state.page !== "viewer" || !state.report?.modules?.length) return;

  if (!state.presentation.active) {
    state.presentation.active = true;
    state.presentation.moduleId = pickPresentationModuleId(preferredModuleId);
    state.presentation.fullscreenRequested = false;
    state.presentation.returnScrollY = window.scrollY || 0;
    state.presentation.zoom = null;
    state.presentation.zoomTouched = false;
    state.presentation.toolbarHover = false;
    document.body.classList.add("is-presenting");
    app.classList.add("presentation-app");
    ensurePresentationOverlay();
    setPresentationTool(state.presentation.tool || "laser");
    showPresentationToolbar({ delay: 3200 });
  } else if (preferredModuleId) {
    state.presentation.moduleId = pickPresentationModuleId(preferredModuleId);
  }

  updatePresentationView();
  window.scrollTo(0, 0);

  if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
    state.presentation.fullscreenRequested = true;
    try {
      await document.documentElement.requestFullscreen();
    } catch (error) {
      state.presentation.fullscreenRequested = false;
      console.warn("Fullscreen request failed.", error);
    }
  }
}

function exitPresentationMode(options = {}) {
  if (!state.presentation.active) return;

  state.presentation.active = false;
  state.presentation.currentStroke = null;
  state.presentation.fullscreenRequested = false;
  const returnScrollY = state.presentation.returnScrollY || 0;
  cancelPresentationToolbarTimer();
  document.body.classList.remove("is-presenting");
  document.body.classList.remove("presentation-toolbar-hidden");
  removePresentationToolClasses();
  app.classList.remove("presentation-app");
  hidePresentationLaser();

  document.querySelectorAll(".viewer-content .section-card").forEach((section) => {
    section.classList.remove("presentation-active");
    const slot = section.closest(".presentation-slide-slot");
    slot?.classList.remove("presentation-slot-active");
    if (slot) {
      slot.style.width = "";
      slot.style.minHeight = "";
    }
  });

  state.presentation.refs?.root?.remove();
  state.presentation.refs = null;
  window.requestAnimationFrame(() => {
    window.scrollTo(0, returnScrollY);
  });

  if (!options.skipFullscreen && document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch((error) => {
      console.warn("Fullscreen exit failed.", error);
    });
  }
}

function pickPresentationModuleId(preferredModuleId = null) {
  const modules = getPresentationModules();
  if (!modules.length) return null;
  if (preferredModuleId && modules.some((module) => module.id === preferredModuleId)) {
    return preferredModuleId;
  }

  const hashModuleId = safeDecodeURIComponent(window.location.hash || "").replace(/^#/, "");
  if (hashModuleId && modules.some((module) => module.id === hashModuleId)) {
    return hashModuleId;
  }

  const nearestModuleId = findNearestViewerModuleId();
  if (nearestModuleId && modules.some((module) => module.id === nearestModuleId)) {
    return nearestModuleId;
  }

  return modules[0].id;
}

function getPresentationModules() {
  return Array.isArray(state.report?.modules) ? state.report.modules : [];
}

function findNearestViewerModuleId() {
  const sections = Array.from(document.querySelectorAll(".viewer-content .section-card"));
  if (!sections.length) return null;

  let bestSection = sections[0];
  let bestDistance = Infinity;
  sections.forEach((section) => {
    const rect = section.getBoundingClientRect();
    const distance = Math.abs(rect.top);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestSection = section;
    }
  });
  return bestSection.id || null;
}

function getPresentationModuleIndex() {
  const modules = getPresentationModules();
  const index = modules.findIndex((module) => module.id === state.presentation.moduleId);
  return index >= 0 ? index : 0;
}

function setPresentationModuleIndex(nextIndex) {
  const modules = getPresentationModules();
  if (!modules.length) return;
  const boundedIndex = clampNumber(nextIndex, 0, modules.length - 1);
  state.presentation.moduleId = modules[boundedIndex].id;
  updatePresentationView();
}

function goPresentationPage(delta) {
  setPresentationModuleIndex(getPresentationModuleIndex() + delta);
}

function updatePresentationView() {
  if (!state.presentation.active) return;
  const modules = getPresentationModules();
  if (!modules.length) return;

  if (!modules.some((module) => module.id === state.presentation.moduleId)) {
    state.presentation.moduleId = modules[0].id;
  }

  document.querySelectorAll(".viewer-content .section-card").forEach((section) => {
    const active = section.id === state.presentation.moduleId;
    section.classList.toggle("presentation-active", active);
    section.closest(".presentation-slide-slot")?.classList.toggle("presentation-slot-active", active);
  });

  getPresentationScrollContainer()?.scrollTo({ top: 0, left: 0 });
  updatePresentationToolbar();
  hidePresentationLaser();
  if (!state.presentation.zoomTouched) {
    fitPresentationZoomToScreen();
  } else {
    syncPresentationSlideScale();
  }
  resizePresentationCanvas();
}

function ensurePresentationOverlay() {
  if (state.presentation.refs?.root?.isConnected) {
    return state.presentation.refs;
  }

  const root = el("div", "presentation-overlay");
  const canvas = document.createElement("canvas");
  canvas.className = "presentation-annotation-canvas";
  canvas.addEventListener("pointerdown", handlePresentationCanvasPointerDown);
  canvas.addEventListener("pointermove", handlePresentationCanvasPointerMove);
  canvas.addEventListener("pointerup", handlePresentationCanvasPointerUp);
  canvas.addEventListener("pointercancel", handlePresentationCanvasPointerUp);
  canvas.addEventListener("wheel", handlePresentationCanvasWheel, { passive: false });

  const laser = el("div", "presentation-laser");
  const toolbar = el("div", "presentation-toolbar");
  toolbar.addEventListener("pointerenter", () => {
    state.presentation.toolbarHover = true;
    showPresentationToolbar();
  });
  toolbar.addEventListener("pointerleave", () => {
    state.presentation.toolbarHover = false;
    schedulePresentationToolbarHide();
  });
  toolbar.addEventListener("focusin", () => {
    state.presentation.toolbarHover = true;
    showPresentationToolbar();
  });
  toolbar.addEventListener("focusout", () => {
    state.presentation.toolbarHover = false;
    schedulePresentationToolbarHide();
  });
  const prevButton = presentationButton("上一页", () => goPresentationPage(-1));
  const pageLabel = el("div", "presentation-page-indicator");
  const nextButton = presentationButton("下一页", () => goPresentationPage(1));

  const cursorTool = presentationToolButton("光标", "cursor");
  const laserTool = presentationToolButton("激光笔", "laser");
  const penTool = presentationToolButton("写字笔", "pen");
  const clearButton = presentationButton("清空批注", clearCurrentPresentationStrokes);
  const zoomControl = renderPresentationZoomControl();
  const exitButton = presentationButton("退出", () => exitPresentationMode());

  toolbar.append(
    prevButton,
    pageLabel,
    nextButton,
    el("span", "presentation-toolbar-divider"),
    cursorTool,
    laserTool,
    penTool,
    clearButton,
    el("span", "presentation-toolbar-divider"),
    zoomControl,
    el("span", "presentation-toolbar-divider"),
    exitButton
  );

  const toolbarPeek = presentationButton("工具", () => {
    showPresentationToolbar({ delay: 3600 });
  });
  toolbarPeek.classList.add("presentation-toolbar-peek");
  toolbarPeek.title = "显示汇报工具条";

  root.append(canvas, laser, toolbar, toolbarPeek);
  document.body.append(root);

  state.presentation.refs = {
    root,
    canvas,
    laser,
    toolbar,
    toolbarPeek,
    prevButton,
    nextButton,
    pageLabel,
    clearButton,
    zoomInput: zoomControl.querySelector("input"),
    zoomLabel: zoomControl.querySelector("[data-presentation-zoom-label]"),
    toolButtons: [cursorTool, laserTool, penTool],
  };
  resizePresentationCanvas();
  return state.presentation.refs;
}

function presentationButton(label, onClick) {
  const node = button(label, "presentation-btn", onClick);
  node.addEventListener("pointerdown", (event) => event.stopPropagation());
  return node;
}

function presentationToolButton(label, tool) {
  const node = presentationButton(label, () => setPresentationTool(tool));
  node.dataset.presentationTool = tool;
  return node;
}

function cancelPresentationToolbarTimer() {
  if (!state.presentation.toolbarHideTimer) return;
  window.clearTimeout(state.presentation.toolbarHideTimer);
  state.presentation.toolbarHideTimer = null;
}

function showPresentationToolbar(options = {}) {
  if (!state.presentation.active) return;
  document.body.classList.remove("presentation-toolbar-hidden");
  cancelPresentationToolbarTimer();
  schedulePresentationToolbarHide(options.delay);
}

function schedulePresentationToolbarHide(delay = 2400) {
  if (!state.presentation.active || state.presentation.toolbarHover) return;
  cancelPresentationToolbarTimer();
  state.presentation.toolbarHideTimer = window.setTimeout(() => {
    if (!state.presentation.active || state.presentation.toolbarHover) return;
    document.body.classList.add("presentation-toolbar-hidden");
    state.presentation.toolbarHideTimer = null;
  }, delay);
}

function renderPresentationZoomControl() {
  const wrap = el("label", "presentation-zoom-control");
  const text = el("span", null, "缩放");
  const input = document.createElement("input");
  input.type = "range";
  input.min = "0.75";
  input.max = "3.5";
  input.step = "0.05";
  input.value = String(state.presentation.zoom || 1.25);
  const value = el("span", "presentation-zoom-value");
  value.dataset.presentationZoomLabel = "true";
  input.addEventListener("input", () => {
    setPresentationZoom(Number(input.value), { user: true });
  });
  wrap.append(text, input, value);
  return wrap;
}

function setPresentationZoom(value, options = {}) {
  const zoom = clampNumber(Number(value) || 1, 0.75, 3.5);
  state.presentation.zoom = zoom;
  if (options.user) {
    state.presentation.zoomTouched = true;
  }
  document.documentElement.style.setProperty("--presentation-zoom", zoom.toFixed(2));
  if (state.presentation.refs?.zoomInput) {
    state.presentation.refs.zoomInput.value = zoom.toFixed(2);
  }
  if (state.presentation.refs?.zoomLabel) {
    state.presentation.refs.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  }
  syncPresentationSlideScale();
}

function setPresentationTool(tool) {
  if (!PRESENTATION_TOOLS.includes(tool)) return;
  state.presentation.tool = tool;
  removePresentationToolClasses();
  document.body.classList.add(`presentation-tool-${tool}`);
  if (tool !== "laser") {
    hidePresentationLaser();
  }
  updatePresentationToolbar();
}

function removePresentationToolClasses() {
  PRESENTATION_TOOLS.forEach((tool) => {
    document.body.classList.remove(`presentation-tool-${tool}`);
  });
}

function updatePresentationToolbar() {
  const refs = state.presentation.refs;
  if (!refs) return;

  const modules = getPresentationModules();
  const index = getPresentationModuleIndex();
  refs.pageLabel.textContent = modules.length ? `${index + 1} / ${modules.length}` : "0 / 0";
  refs.prevButton.disabled = index <= 0;
  refs.nextButton.disabled = index >= modules.length - 1;
  refs.clearButton.disabled = !getCurrentPresentationStrokes().length;
  if (refs.zoomInput && document.activeElement !== refs.zoomInput) {
    refs.zoomInput.value = String(state.presentation.zoom || 1);
  }
  if (refs.zoomLabel) {
    refs.zoomLabel.textContent = `${Math.round((state.presentation.zoom || 1) * 100)}%`;
  }
  refs.toolButtons.forEach((buttonNode) => {
    buttonNode.classList.toggle("is-active", buttonNode.dataset.presentationTool === state.presentation.tool);
  });
}

function handlePresentationFullscreenChange() {
  if (!state.presentation.active) return;
  if (state.presentation.fullscreenRequested && !document.fullscreenElement) {
    exitPresentationMode({ skipFullscreen: true });
  }
}

function handlePresentationKeydown(event) {
  if (!state.presentation.active) return;
  if (event.defaultPrevented) return;
  if (event.target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
  showPresentationToolbar();

  if (event.key === "Escape") {
    event.preventDefault();
    exitPresentationMode();
    return;
  }

  if (event.ctrlKey || event.metaKey || event.altKey) return;

  const key = event.key.toLowerCase();
  if (["arrowright", "pagedown", "enter", " "].includes(key)) {
    event.preventDefault();
    goPresentationPage(1);
    return;
  }
  if (["arrowleft", "pageup", "backspace"].includes(key)) {
    event.preventDefault();
    goPresentationPage(-1);
    return;
  }
  if (key === "home") {
    event.preventDefault();
    setPresentationModuleIndex(0);
    return;
  }
  if (key === "end") {
    event.preventDefault();
    setPresentationModuleIndex(getPresentationModules().length - 1);
    return;
  }
  if (key === "l") {
    event.preventDefault();
    setPresentationTool("laser");
    return;
  }
  if (key === "p") {
    event.preventDefault();
    setPresentationTool("pen");
    return;
  }
  if (key === "v") {
    event.preventDefault();
    setPresentationTool("cursor");
    return;
  }
  if (key === "c") {
    event.preventDefault();
    clearCurrentPresentationStrokes();
    return;
  }
  if (key === "arrowdown") {
    event.preventDefault();
    scrollActivePresentationSection(Math.max(window.innerHeight * 0.72, 360));
    return;
  }
  if (key === "arrowup") {
    event.preventDefault();
    scrollActivePresentationSection(-Math.max(window.innerHeight * 0.72, 360));
  }
}

function handlePresentationDocumentClick(event) {
  if (!state.presentation.active) return;
  if (event.defaultPrevented || event.button !== 0) return;
  if (state.presentation.tool === "pen") return;
  if (event.target?.closest?.(".presentation-toolbar, .presentation-toolbar-peek, button, input, select, textarea, a, summary, details")) {
    return;
  }
  event.preventDefault();
  goPresentationPage(1);
  showPresentationToolbar();
}

function handlePresentationPointerMove(event) {
  if (!state.presentation.active) return;
  if (event.clientY > window.innerHeight - 116) {
    showPresentationToolbar();
  }
  if (state.presentation.tool !== "laser") return;
  positionPresentationLaser(event.clientX, event.clientY);
}

function positionPresentationLaser(x, y) {
  const laser = state.presentation.refs?.laser;
  if (!laser) return;
  laser.style.left = `${x}px`;
  laser.style.top = `${y}px`;
  laser.classList.add("is-visible");
}

function hidePresentationLaser() {
  state.presentation.refs?.laser?.classList.remove("is-visible");
}

function schedulePresentationCanvasResize() {
  if (!state.presentation.active) return;
  if (state.presentation.resizeRaf) {
    window.cancelAnimationFrame(state.presentation.resizeRaf);
  }
  state.presentation.resizeRaf = window.requestAnimationFrame(() => {
    state.presentation.resizeRaf = null;
    resizePresentationCanvas();
  });
}

function resizePresentationCanvas() {
  const canvas = state.presentation.refs?.canvas;
  if (!canvas) return;
  const dpr = Math.max(window.devicePixelRatio || 1, 1);
  const width = Math.max(1, Math.floor(window.innerWidth));
  const height = Math.max(1, Math.floor(window.innerHeight));
  const nextWidth = Math.floor(width * dpr);
  const nextHeight = Math.floor(height * dpr);

  if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
    canvas.width = nextWidth;
    canvas.height = nextHeight;
  }
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  if (!state.presentation.zoomTouched) {
    fitPresentationZoomToScreen();
  } else {
    syncPresentationSlideScale();
  }
  redrawPresentationCanvas();
}

function handlePresentationCanvasPointerDown(event) {
  if (!state.presentation.active || state.presentation.tool !== "pen" || event.button !== 0) return;
  event.preventDefault();
  const stroke = {
    color: "#d83a2e",
    width: 4,
    points: [normalizePresentationPoint(event)],
  };
  getCurrentPresentationStrokes().push(stroke);
  state.presentation.currentStroke = stroke;
  event.currentTarget.setPointerCapture?.(event.pointerId);
  redrawPresentationCanvas();
  updatePresentationToolbar();
}

function handlePresentationCanvasPointerMove(event) {
  if (!state.presentation.currentStroke) return;
  event.preventDefault();
  addPointToCurrentPresentationStroke(event);
}

function handlePresentationCanvasPointerUp(event) {
  if (!state.presentation.currentStroke) return;
  event.preventDefault();
  addPointToCurrentPresentationStroke(event);
  if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
    event.currentTarget.releasePointerCapture(event.pointerId);
  }
  state.presentation.currentStroke = null;
  redrawPresentationCanvas();
  updatePresentationToolbar();
}

function handlePresentationCanvasWheel(event) {
  if (!state.presentation.active || state.presentation.tool !== "pen" || state.presentation.currentStroke) return;
  event.preventDefault();
  scrollActivePresentationSection(event.deltaY);
}

function getActivePresentationSection() {
  if (!state.presentation.active || !state.presentation.moduleId) return null;
  return document.querySelector(`.viewer-content .section-card.presentation-active#${CSS.escape(state.presentation.moduleId)}`);
}

function getPresentationScrollContainer() {
  return document.querySelector(".viewer-content");
}

function scrollActivePresentationSection(deltaY) {
  const container = getPresentationScrollContainer();
  if (!container) return;
  container.scrollBy({ top: deltaY, left: 0, behavior: "auto" });
}

function fitPresentationZoomToScreen() {
  const section = getActivePresentationSection();
  if (!state.presentation.active || !section) return;
  const availableWidth = Math.max(320, window.innerWidth - 56);
  const baseWidth = Math.max(section.offsetWidth, 1);
  const zoom = clampNumber(availableWidth / baseWidth, 1, 3.5);
  setPresentationZoom(zoom);
}

function syncPresentationSlideScale() {
  if (!state.presentation.active) return;
  const section = getActivePresentationSection();
  const slot = section?.closest(".presentation-slide-slot");
  if (!section || !slot) return;

  window.requestAnimationFrame(() => {
    if (!state.presentation.active || !section.isConnected || !slot.isConnected) return;
    const zoom = state.presentation.zoom || 1;
    const width = Math.max(section.offsetWidth, 1);
    const height = Math.max(section.offsetHeight, 1);
    slot.style.width = `${Math.ceil(width * zoom)}px`;
    slot.style.minHeight = `${Math.ceil(height * zoom)}px`;
    centerPresentationSlide();
  });
}

function centerPresentationSlide() {
  const container = getPresentationScrollContainer();
  if (!container) return;
  const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth);
  container.scrollLeft = maxScrollLeft / 2;
}

function addPointToCurrentPresentationStroke(event) {
  const stroke = state.presentation.currentStroke;
  if (!stroke) return;
  const point = normalizePresentationPoint(event);
  const previous = stroke.points[stroke.points.length - 1];
  if (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) > 0.002) {
    stroke.points.push(point);
    redrawPresentationCanvas();
  }
}

function normalizePresentationPoint(event) {
  return {
    x: clampNumber(event.clientX / Math.max(window.innerWidth, 1), 0, 1),
    y: clampNumber(event.clientY / Math.max(window.innerHeight, 1), 0, 1),
  };
}

function getCurrentPresentationStrokes() {
  const moduleId = state.presentation.moduleId || "";
  if (!moduleId) return [];
  if (!state.presentation.strokesByModule.has(moduleId)) {
    state.presentation.strokesByModule.set(moduleId, []);
  }
  return state.presentation.strokesByModule.get(moduleId);
}

function clearCurrentPresentationStrokes() {
  const moduleId = state.presentation.moduleId || "";
  if (!moduleId) return;
  state.presentation.strokesByModule.set(moduleId, []);
  state.presentation.currentStroke = null;
  redrawPresentationCanvas();
  updatePresentationToolbar();
}

function redrawPresentationCanvas() {
  const canvas = state.presentation.refs?.canvas;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const dpr = Math.max(window.devicePixelRatio || 1, 1);
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  getCurrentPresentationStrokes().forEach((stroke) => {
    drawPresentationStroke(ctx, stroke, width, height);
  });
}

function drawPresentationStroke(ctx, stroke, width, height) {
  const points = stroke.points || [];
  if (!points.length) return;

  ctx.save();
  ctx.strokeStyle = stroke.color || "#d83a2e";
  ctx.fillStyle = stroke.color || "#d83a2e";
  ctx.lineWidth = stroke.width || 4;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const first = {
    x: points[0].x * width,
    y: points[0].y * height,
  };
  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(first.x, first.y, (stroke.width || 4) / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  points.slice(1).forEach((point) => {
    ctx.lineTo(point.x * width, point.y * height);
  });
  ctx.stroke();
  ctx.restore();
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    return value;
  }
}

function initEditor() {
  app.innerHTML = "";
  app.className = "app-shell editor-shell";
  const rollbackButton = button("回退", "btn-ghost", handleRollback);

  const topbar = buildTopbar({
    title: state.report.meta.title,
    subtitle: state.report.meta.subtitle,
    actions: [
      renderReportSwitcher(),
      renderCreateReportButton(),
      renderDeleteReportButton(),
      rollbackButton,
      button("重新读取", "btn-ghost", handleReload),
      linkButton(buildViewerUrl(), "查看展示页", "btn-ghost"),
      statusChip("自动保存已开启"),
    ],
  });

  app.append(topbar);
  bindReportTitleEdit(topbar);
  const titleNode = topbar.querySelector(".topbar-title strong");
  const subtitleNode = topbar.querySelector(".topbar-title span");

  const layout = el("div", "editor-layout");
  const nav = el("aside", "editor-nav");
  const preview = el("main", "editor-preview");
  const inspector = el("aside", "editor-inspector");
  layout.append(nav, preview, inspector);
  app.append(layout);

  state.editorRefs = {
    nav,
    preview,
    inspector,
    chip: topbar.querySelector(".status-chip"),
    rollbackButton,
    titleNode,
    subtitleNode,
  };

  renderEditorNav();
  renderEditorPreview();
  renderEditorInspector();
  bindEditorPasteImage();
  updateRollbackButtonState();
  if (!state.isDirty && !state.autosaveInFlight) {
    setStatus("自动保存已开启");
  }
}

function buildTopbar({ title, subtitle, actions }) {
  const topbar = el("div", "topbar");
  const titleWrap = el("div", "topbar-title");
  titleWrap.append(el("strong", null, title), el("span", null, subtitle));
  const actionWrap = el("div", "toolbar-actions");
  actions.forEach((item) => actionWrap.append(item));
  topbar.append(titleWrap, actionWrap);
  return topbar;
}

function bindReportTitleEdit(topbar) {
  const titleWrap = topbar.querySelector(".topbar-title");
  if (!titleWrap) return;
  titleWrap.classList.add("topbar-title-editable");
  titleWrap.tabIndex = 0;
  titleWrap.role = "button";
  titleWrap.title = "点击修改 PPT 名称和副标题";
  titleWrap.addEventListener("click", () => {
    openRenameReportDialog();
  });
  titleWrap.addEventListener("keydown", (event) => {
    if (!["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    openRenameReportDialog();
  });
}

function renderReportSwitcher() {
  const reports = getReportEntries();
  const label = el("label", "report-switcher");
  label.append(el("span", null, "汇报"));

  const select = document.createElement("select");
  reports.forEach((entry) => {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = entry.title || entry.id;
    select.append(option);
  });
  select.value = state.reportId || reports[0]?.id || "";
  select.addEventListener("change", () => {
    void handleReportSwitch(select.value, select);
  });
  label.append(select);
  return label;
}

function renderCreateReportButton() {
  const node = button("新建PPT", "btn-ghost", () => {
    if (state.reportsIndex?.legacy_single_report) {
      window.alert("当前运行的本地服务还是旧版，只能编辑当前汇报。请重启 server.py 后再新建 PPT。");
      return;
    }
    openCreateReportDialog();
  });
  node.title = "创建一份新的独立汇报";
  return node;
}

function renderDeleteReportButton() {
  const node = button("删除PPT", "btn-danger", () => {
    void handleDeleteCurrentReport();
  });
  const canDelete = canDeleteCurrentReport();
  node.disabled = !canDelete;
  node.title = canDelete ? "删除当前 PPT，并切换到另一份汇报" : "至少要保留一份汇报";
  return node;
}

function canDeleteCurrentReport() {
  return getReportEntries().length > 1;
}

function getFallbackReportEntryAfterDelete(reportId = state.reportId) {
  const reports = getReportEntries();
  const index = reports.findIndex((entry) => entry.id === reportId);
  if (index < 0) {
    return reports[0] || null;
  }
  return reports[index + 1] || reports[index - 1] || null;
}

async function handleReportSwitch(nextReportId, selectNode) {
  if (!nextReportId || nextReportId === state.reportId) return;

  if (state.page === "editor" && (state.isDirty || state.autosaveInFlight)) {
    const confirmed = window.confirm("当前汇报还有尚未自动保存完成的修改。切换后这些本地变更会丢失，继续切换吗？");
    if (!confirmed) {
      selectNode.value = state.reportId;
      return;
    }
  }

  invalidateEditorSaveSession();
  state.reportId = nextReportId;
  state.activeModuleId = null;
  state.addMenuOpen = false;
  state.isDirty = false;
  try {
    state.report = await loadCurrentReport();
    state.activeModuleId = getInitialModuleId();
    resetEditorSaveState(state.report);
    syncCurrentUrl();
  } catch (error) {
    console.error(error);
    renderError(error);
    return;
  }

  if (state.page === "editor") {
    initEditor();
    return;
  }
  renderViewer();
}

function openCreateReportDialog() {
  if (state.page === "editor" && (state.isDirty || state.autosaveInFlight)) {
    const confirmed = window.confirm("当前汇报还有尚未自动保存完成的修改。继续新建 PPT 的话，这些本地变更会丢失。");
    if (!confirmed) return;
  }

  closeTextEditor();

  const backdrop = el("div", "inline-modal-backdrop");
  const modal = el("div", "inline-modal create-report-modal");
  modal.append(el("h3", null, "新建 PPT"));

  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.value = "新的汇报";
  titleInput.placeholder = "例如：组会汇报 2026-04";

  const subtitleInput = document.createElement("textarea");
  subtitleInput.value = "";
  subtitleInput.placeholder = "可选：这份 PPT 的副标题或汇报主线";

  const idInput = document.createElement("input");
  idInput.type = "text";
  idInput.placeholder = "可选，例如 group_meeting_2026_04";

  const status = el("div", "modal-status");
  modal.append(
    modalField("标题", titleInput),
    modalField("副标题", subtitleInput),
    modalField("文件标识", idInput, "可留空；留空时会自动生成一个不冲突的 id。"),
    status
  );

  const actions = el("div", "inline-modal-actions");
  const cancel = button("取消", "btn-ghost", () => closeTextEditor());
  const create = button("创建并编辑", "btn", async () => {
    await createReportFromDialog({
      titleInput,
      subtitleInput,
      idInput,
      status,
      createButton: create,
    });
  });
  actions.append(cancel, create);
  modal.append(actions);
  backdrop.append(modal);

  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) {
      closeTextEditor();
    }
  });

  [titleInput, subtitleInput, idInput].forEach((input) => {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeTextEditor();
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        create.click();
      }
    });
  });

  document.body.append(backdrop);
  titleInput.focus();
  titleInput.select();
}

function modalField(label, input, helpText = "") {
  const field = el("label", "modal-field");
  field.append(el("span", null, label), input);
  if (helpText) {
    field.append(el("small", null, helpText));
  }
  return field;
}

async function createReportFromDialog({ titleInput, subtitleInput, idInput, status, createButton }) {
  const title = titleInput.value.trim();
  if (!title) {
    status.textContent = "标题不能为空。";
    titleInput.focus();
    return;
  }

  createButton.disabled = true;
  createButton.textContent = "正在创建...";
  status.textContent = "正在创建新的 PPT 文件...";

  try {
    const result = await apiPost("/api/reports", {
      title,
      subtitle: subtitleInput.value.trim(),
      report_id: idInput.value.trim(),
    });

    state.reportsIndex = result.reports_index || await apiGet("/api/reports");
    state.reportId = result.report_id;
    state.report = result.report || await loadCurrentReport();
    state.activeModuleId = getInitialModuleId();
    state.addMenuOpen = false;
    resetEditorSaveState(state.report);
    closeTextEditor();

    if (state.page === "editor") {
      syncCurrentUrl();
      initEditor();
      setStatus("已创建新的 PPT");
      return;
    }

    window.location.href = buildEditorUrl(state.activeModuleId);
  } catch (error) {
    console.error(error);
    status.textContent = `创建失败：${error.message}`;
    createButton.disabled = false;
    createButton.textContent = "创建并编辑";
  }
}

function openRenameReportDialog() {
  closeTextEditor();

  const backdrop = el("div", "inline-modal-backdrop");
  const modal = el("div", "inline-modal create-report-modal");
  modal.append(el("h3", null, "重命名 PPT"));

  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.value = state.report?.meta?.title || getActiveReportEntry()?.title || "";
  titleInput.placeholder = "请输入新的 PPT 标题";

  const subtitleInput = document.createElement("textarea");
  subtitleInput.value = state.report?.meta?.subtitle || getActiveReportEntry()?.subtitle || "";
  subtitleInput.placeholder = "可选：更新这份 PPT 的副标题";

  const idInput = document.createElement("input");
  idInput.type = "text";
  idInput.value = state.reportId || "";
  idInput.readOnly = true;

  const status = el("div", "modal-status");
  modal.append(
    modalField("标题", titleInput),
    modalField("副标题", subtitleInput),
    modalField("文件标识", idInput, "这里保持不变；当前功能只修改 PPT 名称，不改 report_id 和文件路径。"),
    status
  );

  const actions = el("div", "inline-modal-actions");
  const cancel = button("取消", "btn-ghost", () => closeTextEditor());
  const rename = button("保存名称", "btn", async () => {
    await renameReportFromDialog({
      titleInput,
      subtitleInput,
      status,
      renameButton: rename,
    });
  });
  actions.append(cancel, rename);
  modal.append(actions);
  backdrop.append(modal);

  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) {
      closeTextEditor();
    }
  });

  [titleInput, subtitleInput].forEach((input) => {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeTextEditor();
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        rename.click();
      }
    });
  });

  document.body.append(backdrop);
  titleInput.focus();
  titleInput.select();
}

async function renameReportFromDialog({ titleInput, subtitleInput, status, renameButton }) {
  const title = titleInput.value.trim();
  if (!title) {
    status.textContent = "标题不能为空。";
    titleInput.focus();
    return;
  }

  renameButton.disabled = true;
  renameButton.textContent = "正在保存...";
  status.textContent = "正在更新当前 PPT 名称...";

  try {
    const ready = await settleEditorBeforeRename(status);
    if (!ready) {
      renameButton.disabled = false;
      renameButton.textContent = "保存名称";
      return;
    }

    const result = await apiPost("/api/reports/rename", {
      report_id: state.reportId,
      title,
      subtitle: subtitleInput.value.trim(),
    });

    state.reportsIndex = result.reports_index || state.reportsIndex;
    state.report = result.report || state.report;
    syncReportEntryFromCurrentReport(state.report);
    resetEditorSaveState(state.report);
    closeTextEditor();

    if (state.page === "editor") {
      initEditor();
      setStatus("已更新当前 PPT 名称");
      return;
    }

    renderViewer();
  } catch (error) {
    console.error(error);
    status.textContent = `保存失败：${error.message}`;
    renameButton.disabled = false;
    renameButton.textContent = "保存名称";
  }
}

async function handleDeleteCurrentReport() {
  if (!canDeleteCurrentReport()) {
    window.alert("至少需要保留一份汇报，当前这份不能直接删除。");
    return;
  }

  const entry = getActiveReportEntry();
  const fallback = getFallbackReportEntryAfterDelete(state.reportId);
  const title = entry?.title || state.report?.meta?.title || state.reportId || "当前汇报";
  const warnings = [];
  if (state.page === "editor" && (state.isDirty || state.autosaveInFlight || state.autosaveTimer)) {
    warnings.push("当前还有尚未自动保存完成的本地修改，删除后这些改动会一起丢失。");
  }
  if (fallback) {
    warnings.push(`删除后会自动切换到“${fallback.title || fallback.id}”。`);
  }

  const confirmed = window.confirm(`删除这份 PPT 吗？\n\n${title}${warnings.length ? `\n\n${warnings.join("\n")}` : ""}`);
  if (!confirmed) return;

  invalidateEditorSaveSession();

  try {
    const result = await apiPost("/api/reports/delete", { report_id: state.reportId });
    state.reportsIndex = result.reports_index || await apiGet("/api/reports");
    state.reportId = result.next_report_id || state.reportsIndex.default_report_id;
    state.report = await loadCurrentReport();
    state.activeModuleId = getInitialModuleId();
    state.addMenuOpen = false;
    resetEditorSaveState(state.report);
    syncCurrentUrl();

    if (state.page === "editor") {
      initEditor();
      setStatus(`已删除 ${title}`);
      return;
    }

    renderViewer();
  } catch (error) {
    console.error(error);
    if (state.page === "editor") {
      setStatus(`删除失败：${error.message}`);
      return;
    }
    window.alert(`删除失败：${error.message}`);
  }
}

function linkButton(href, label, className = "btn-ghost") {
  const link = document.createElement("a");
  link.href = href;
  link.className = className;
  link.textContent = label;
  return link;
}

function button(label, className, onClick) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = className;
  node.textContent = label;
  node.addEventListener("click", onClick);
  return node;
}

function statusChip(text) {
  return el("div", "status-chip", text);
}

async function flushAutoSave() {
  if (state.page !== "editor") return;
  state.autosaveTimer = null;

  if (!state.isDirty || reportsEqual(state.report, state.lastSavedReport)) {
    state.isDirty = false;
    updateRollbackButtonState();
    return;
  }

  if (state.autosaveInFlight) {
    state.autosaveQueued = true;
    return;
  }

  const payload = cloneData(state.report);
  const previousSnapshot = cloneData(state.lastSavedReport);
  const sessionNonce = state.editorSessionNonce;
  let saveSucceeded = false;

  state.autosaveInFlight = true;
  setStatus("正在自动保存...");
  updateRollbackButtonState();

  try {
    await apiPost(reportApiUrl(), payload);
    if (sessionNonce !== state.editorSessionNonce) return;

    if (previousSnapshot && !reportsEqual(previousSnapshot, payload)) {
      state.previousSavedReport = previousSnapshot;
    }
    state.lastSavedReport = cloneData(payload);
    syncReportEntryFromCurrentReport(payload);
    saveSucceeded = true;

    if (reportsEqual(state.report, payload)) {
      state.isDirty = false;
      setStatus(`已自动保存到 ${getActiveReportEntry()?.title || state.reportId}`);
    } else {
      state.isDirty = true;
      state.autosaveQueued = true;
      setStatus("已保存上一轮修改，正在继续自动保存...");
    }
  } catch (error) {
    if (sessionNonce !== state.editorSessionNonce) return;
    console.error(error);
    state.isDirty = true;
    setStatus(`自动保存失败：${error.message}`);
  } finally {
    if (sessionNonce !== state.editorSessionNonce) return;
    state.autosaveInFlight = false;
    updateRollbackButtonState();
    if (saveSucceeded && (state.autosaveQueued || (state.isDirty && !reportsEqual(state.report, state.lastSavedReport)))) {
      scheduleAutoSave(240);
    }
  }
}

async function handleRollback() {
  const mode = getRollbackMode();
  if (!mode) {
    setStatus("当前没有可回退的版本");
    return;
  }

  const preferredModuleId = state.activeModuleId;
  if (mode === "discard-pending") {
    const confirmed = window.confirm("回退到最近一次已自动保存的版本吗？当前尚未自动保存的修改会被丢弃。");
    if (!confirmed) return;
    invalidateEditorSaveSession();
    state.report = cloneData(state.lastSavedReport);
    state.activeModuleId = pickModuleId(preferredModuleId);
    state.isDirty = false;
    rerenderEditor();
    setStatus("已回到最近一次自动保存版本");
    updateRollbackButtonState();
    return;
  }

  const confirmed = window.confirm("回退到上一次自动保存前的版本吗？这次回退会自动保存。");
  if (!confirmed) return;
  invalidateEditorSaveSession();
  state.report = cloneData(state.previousSavedReport);
  state.activeModuleId = pickModuleId(preferredModuleId);
  rerenderEditor();
  markDirty("已回退到上一次自动保存版本");
}

async function handleReload() {
  invalidateEditorSaveSession();
  state.report = await loadCurrentReport();
  state.activeModuleId = pickModuleId(state.activeModuleId);
  resetEditorSaveState(state.report);
  rerenderEditor();
  setStatus("已从磁盘重新读取");
}

function setStatus(text) {
  if (state.editorRefs?.chip) {
    state.editorRefs.chip.textContent = text;
  }
}

function markDirty(text) {
  state.isDirty = true;
  setStatus(formatDirtyStatus(text));
  updateRollbackButtonState();
  scheduleAutoSave();
}

function updateTopbarMeta() {
  if (!state.editorRefs) return;
  state.editorRefs.titleNode.textContent = state.report.meta.title;
  state.editorRefs.subtitleNode.textContent = state.report.meta.subtitle || "";
}

function syncReportEntryFromCurrentReport(report = state.report) {
  const entry = getActiveReportEntry();
  const meta = report?.meta;
  if (!entry || !meta) return;
  entry.title = meta.title || entry.title;
  entry.subtitle = meta.subtitle || "";
}

function rerenderEditor() {
  updateTopbarMeta();
  renderEditorNav();
  renderEditorPreview();
  renderEditorInspector();
  updateRollbackButtonState();
}

function renderEditorNav() {
  const nav = state.editorRefs.nav;
  nav.innerHTML = "";
  nav.append(el("h2", null, "模块列表"));

  state.report.modules.forEach((module, index) => {
    const item = el("div", `module-nav-item${module.id === state.activeModuleId ? " active" : ""}`);
    const main = el("div", "module-nav-main");
    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.innerHTML = `
      <div class="module-nav-label">${escapeHtml(module.label)}</div>
      <div class="module-nav-title">${escapeHtml(module.nav_title || module.title)}</div>
    `;
    selectBtn.addEventListener("click", () => {
      state.activeModuleId = module.id;
      syncEditorUrl();
      renderEditorNav();
      renderEditorPreview();
      renderEditorInspector();
    });
    main.append(selectBtn);

    const actions = el("div", "module-nav-actions");
    const up = el("button", "icon-btn", "↑");
    up.type = "button";
    up.disabled = index === 0;
    up.addEventListener("click", () => moveModule(index, -1));
    const down = el("button", "icon-btn", "↓");
    down.type = "button";
    down.disabled = index === state.report.modules.length - 1;
    down.addEventListener("click", () => moveModule(index, 1));
    const remove = el("button", "icon-btn module-delete-btn", "×");
    remove.type = "button";
    remove.title = "删除模块";
    remove.disabled = state.report.modules.length <= 1;
    remove.addEventListener("click", () => confirmDeleteModule(module));
    actions.append(up, down, remove);
    item.append(main, actions);
    nav.append(item);
  });

  nav.append(renderTemplateInserter());
}

function moveModule(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.report.modules.length) return;
  const modules = state.report.modules;
  [modules[index], modules[target]] = [modules[target], modules[index]];
  state.activeModuleId = modules[target].id;
  rerenderEditor();
  markDirty("模块顺序已修改，记得保存");
}

function confirmDeleteModule(module) {
  if (!module || state.report.modules.length <= 1) {
    setStatus("至少要保留一个模块");
    return;
  }
  const label = `${module.label || ""} ${module.nav_title || module.title || ""}`.trim();
  const confirmed = window.confirm(`删除这个模块吗？${label ? `\n\n${label}` : ""}\n\n如果删错了，可以用“回退”回到上一版。`);
  if (!confirmed) return;
  deleteModuleById(module.id);
}

function deleteModuleById(moduleId) {
  const modules = state.report.modules || [];
  const index = modules.findIndex((module) => module.id === moduleId);
  if (index < 0 || modules.length <= 1) return;
  const [removed] = modules.splice(index, 1);
  state.activeModuleId = modules[Math.min(index, modules.length - 1)]?.id ?? null;
  syncEditorUrl();
  rerenderEditor();
  markDirty(`已删除模块 ${removed?.label || ""}，记得保存`);
}

function renderTemplateInserter() {
  const card = el("section", `template-inserter${state.addMenuOpen ? " open" : ""}`);
  const head = el("div", "template-inserter-head");
  head.append(el("span", null, "新增模块"));
  const add = button("+", "icon-btn template-add-btn", () => {
    state.addMenuOpen = !state.addMenuOpen;
    renderEditorNav();
  });
  add.setAttribute("aria-label", "新增模块");
  head.append(add);
  const actions = el("div", "template-actions");
  MODULE_TEMPLATES.forEach((template) => {
    actions.append(button(template.label, "btn-ghost", () => insertModuleFromTemplate(template)));
  });
  card.append(head, actions);
  return card;
}

function insertModuleFromTemplate(template) {
  const modules = state.report.modules || [];
  state.report.modules = modules;
  const activeIndex = modules.findIndex((module) => module.id === state.activeModuleId);
  const insertIndex = activeIndex >= 0 ? activeIndex + 1 : modules.length;
  const module = createModuleFromTemplate(template, modules.length + 1);
  modules.splice(insertIndex, 0, module);
  state.activeModuleId = module.id;
  state.addMenuOpen = false;
  syncEditorUrl();
  rerenderEditor();
  markDirty(`已插入${template.label}，记得保存`);
}

function syncEditorUrl() {
  if (state.page !== "editor" || !state.activeModuleId) return;
  window.history.replaceState(null, "", buildEditorUrl(state.activeModuleId));
}

function syncCurrentUrl() {
  if (state.page === "editor") {
    window.history.replaceState(null, "", buildEditorUrl(state.activeModuleId));
    return;
  }
  window.history.replaceState(null, "", buildViewerUrl());
}

function createModuleFromTemplate(template, order) {
  const suffix = `${template.id}_${Date.now()}`;
  const module = {
    id: suffix,
    label: `Page ${order}`,
    nav_title: template.navTitle,
    title: template.title,
    question: template.question,
    takeaway: template.takeaway,
    layout: {
      type: template.layoutType,
      emphasis: template.id,
    },
    brief_points: [...template.briefPoints],
    body: template.body.map((block) => ({ ...block })),
    formulas: [],
    visuals: [],
  };

  if (template.withVisual) {
    module.visuals.push(createImagePlaceholderVisual("main", template.placeholder, `visual_${suffix}`, template.visualKind));
  }

  return module;
}

function createImagePlaceholderVisual(
  slot = "aside",
  placeholderText = "双击上传图片，新增图会显示在当前模块下方",
  id = `visual_${Date.now()}`,
  kind = "image_placeholder"
) {
  return {
    id,
    slot,
    mode: "placeholder",
    kind,
    status: "planned",
    placeholder_text: placeholderText,
    note: "",
  };
}

function renderEditorPreview() {
  const preview = state.editorRefs.preview;
  preview.innerHTML = "";
  preview.append(el("h2", null, "当前模块预览"));

  const help = el("div", "editor-help");
  help.innerHTML = `
    <strong>直接编辑</strong>
    <span>双击标题、右侧主句、要点或图片可改；点击图框可切换粘贴目标，Ctrl+V 会替换当前选中的图框。</span>
  `;
  preview.append(help);

  const module = getActiveModule();
  if (!module) {
    preview.append(el("div", "empty-state", "当前没有可预览的模块。"));
    return;
  }

  syncActiveVisualTarget(module);
  preview.append(renderModuleSection(module, { editable: true, detailsOpen: true }));
  queueMathTypeset();
}

function renderEditorInspector() {
  const inspector = state.editorRefs.inspector;
  inspector.innerHTML = "";
  inspector.append(el("h2", null, "结构操作"));

  const module = getActiveModule();
  if (!module) {
    inspector.append(el("div", "empty-state", "请选择一个模块。"));
    return;
  }

  inspector.append(
    renderInspectorMeta(module),
    renderInspectorActions(module),
    renderInspectorPointOutline(module),
    renderInspectorBodyOutline(module),
    renderInspectorFormulaOutline(module),
    renderInspectorVisualOutline(module)
  );
}

function renderInspectorMeta(module) {
  const card = el("section", "panel-card");
  card.append(el("h3", null, "模块元信息"));
  const group = el("div", "field-group");
  group.append(
    textField("模块标签", module.label, (value) => {
      module.label = value;
      rerenderEditor();
      markDirty("模块标签已修改，记得保存");
    }),
    textField("导航标题", module.nav_title, (value) => {
      module.nav_title = value;
      rerenderEditor();
      markDirty("导航标题已修改，记得保存");
    })
  );
  card.append(group);
  return card;
}

function renderInspectorActions(module) {
  const card = el("section", "panel-card");
  card.append(el("h3", null, "快捷动作"));
  const actions = el("div", "stack-actions");
  const signalToggle = button(
    isSignalColumnHidden(module) ? "恢复右侧文字区" : "删除右侧文字区",
    "btn-ghost",
    () => {
      toggleSignalColumn(module, isSignalColumnHidden(module));
    }
  );
  if (!isSignalColumnHidden(module) && !getPrimaryVisual(module)) {
    signalToggle.disabled = true;
    signalToggle.title = "当前没有左侧主视觉，不能只保留图片区。";
  }
  actions.append(
    signalToggle,
    button("新增要点", "btn-ghost", () => {
      module.brief_points = module.brief_points || [];
      module.brief_points.push("新的要点。");
      rerenderEditor();
      markDirty("已新增要点，记得保存");
    }),
    button("新增讲稿备注", "btn-ghost", () => {
      module.body = module.body || [];
      module.body.push({ type: "paragraph", content: "请填写只在详细讲稿里保留的说明。" });
      rerenderEditor();
      markDirty("已新增讲稿备注，记得保存");
    }),
    button("新增图框", "btn-ghost", () => {
      module.visuals = module.visuals || [];
      const visual = createImagePlaceholderVisual("aside", "双击上传图片，这张图会显示在当前模块下方");
      module.visuals.push(visual);
      state.activeVisualId = visual.id;
      rerenderEditor();
      markDirty("已新增图框，Ctrl+V 会粘贴到这个新图框；记得保存");
    }),
    button("新增公式", "btn-ghost", () => {
      module.formulas = module.formulas || [];
      module.formulas.push({
        id: `formula_${Date.now()}`,
        role: "support",
        caption: "New formula",
        latex: "a + b",
      });
      rerenderEditor();
      markDirty("已新增公式，记得保存");
    })
  );
  card.append(actions);
  return card;
}

function renderInspectorBodyOutline(module) {
  const card = el("section", "panel-card");
  card.append(el("h3", null, "正文结构"));
  const body = module.body || [];
  if (!body.length) {
    card.append(el("div", "mini-empty", "当前模块还没有正文块。"));
    return card;
  }
  const stack = el("div", "outline-stack");
  body.forEach((block, index) => {
    const row = el("div", "outline-row");
    const text = el("div", "outline-text");
    text.innerHTML = `
      <strong>${escapeHtml(`正文块 ${index + 1} · ${block.type}`)}</strong>
      <span>${escapeHtml(truncateText(block.content, 56))}</span>
    `;
    const remove = button("删除", "btn-danger", () => {
      body.splice(index, 1);
      module.body = body;
      rerenderEditor();
      markDirty("正文块已删除，记得保存");
    });
    row.append(text, remove);
    stack.append(row);
  });
  card.append(stack);
  return card;
}

function renderInspectorPointOutline(module) {
  const card = el("section", "panel-card");
  card.append(el("h3", null, "右侧要点"));
  if (!module.brief_points?.length) {
    card.append(el("div", "mini-empty", "当前模块还没有右侧要点。"));
    return card;
  }
  const stack = el("div", "outline-stack");
  module.brief_points.forEach((point, index) => {
    const row = el("div", "outline-row");
    const text = el("div", "outline-text");
    text.innerHTML = `
      <strong>${escapeHtml(`要点 ${index + 1}`)}</strong>
      <span>${escapeHtml(truncateText(point, 56))}</span>
    `;
    const remove = button("删除", "btn-danger", () => {
      module.brief_points.splice(index, 1);
      rerenderEditor();
      markDirty("要点已删除，记得保存");
    });
    row.append(text, remove);
    stack.append(row);
  });
  card.append(stack);
  return card;
}

function renderInspectorFormulaOutline(module) {
  const card = el("section", "panel-card");
  card.append(el("h3", null, "公式结构"));
  if (!module.formulas?.length) {
    card.append(el("div", "mini-empty", "当前模块没有公式。"));
    return card;
  }
  const stack = el("div", "outline-stack");
  module.formulas.forEach((formula, index) => {
    const row = el("div", "outline-row");
    const text = el("div", "outline-text");
    text.innerHTML = `
      <strong>${escapeHtml(`公式 ${index + 1} · ${formula.role || "support"}`)}</strong>
      <span>${escapeHtml(formula.caption || "未命名公式")}</span>
    `;
    const remove = button("删除", "btn-danger", () => {
      module.formulas.splice(index, 1);
      rerenderEditor();
      markDirty("公式已删除，记得保存");
    });
    row.append(text, remove);
    stack.append(row);
  });
  card.append(stack);
  return card;
}

function renderInspectorVisualOutline(module) {
  const card = el("section", "panel-card");
  card.append(el("h3", null, "视觉槽位"));
  if (!module.visuals?.length) {
    card.append(el("div", "mini-empty", "当前模块没有视觉槽位。"));
    return card;
  }
  const stack = el("div", "outline-stack");
  module.visuals.forEach((visual, index) => {
    const row = el("div", "outline-row outline-row-visual");
    const text = el("div", "outline-text");
    text.innerHTML = `
      <strong>${escapeHtml(`槽位 ${index + 1} · ${visual.mode}`)}</strong>
      <span>${escapeHtml(visual.kind || visual.placeholder_text || "visual")}</span>
    `;
    const actions = el("div", "row-actions");
    actions.append(
      button("换图", "btn-ghost", async () => {
        await replaceVisualImage(visual);
      }),
      button("粘贴图", "btn-ghost", async () => {
        await pasteVisualImageFromClipboard(visual);
      }),
      button(visual.status === "hidden" ? "显示" : "隐藏", "btn-ghost", () => {
        visual.status = visual.status === "hidden" ? "planned" : "hidden";
        rerenderEditor();
        markDirty("视觉槽位状态已修改，记得保存");
      }),
      button("删除图框", "btn-danger", () => {
        deleteVisualFrame(module, visual);
      })
    );
    row.append(text, actions);
    stack.append(row);
  });
  card.append(stack);
  return card;
}

function getActiveModule() {
  return state.report.modules.find((module) => module.id === state.activeModuleId) || null;
}

function getVisualById(module, visualId) {
  if (!module || !visualId) return null;
  return (module.visuals || []).find((visual) => visual.id === visualId) || null;
}

function isVisualAvailableForPaste(visual) {
  return Boolean(visual) && visual.status !== "hidden";
}

function isVisualPlaceholderCandidate(visual) {
  if (!isVisualAvailableForPaste(visual)) return false;
  return visual.mode === "placeholder" || (!visual.asset_path && visual.kind === "image_placeholder");
}

function getLatestPlaceholderVisual(module) {
  const visuals = module?.visuals || [];
  for (let index = visuals.length - 1; index >= 0; index -= 1) {
    const visual = visuals[index];
    if (isVisualPlaceholderCandidate(visual)) {
      return visual;
    }
  }
  return null;
}

function syncActiveVisualTarget(module) {
  const current = getVisualById(module, state.activeVisualId);
  if (isVisualAvailableForPaste(current)) {
    return current;
  }
  const placeholder = getLatestPlaceholderVisual(module);
  if (placeholder) {
    state.activeVisualId = placeholder.id;
    return placeholder;
  }
  const primary = getPrimaryVisual(module);
  state.activeVisualId = primary?.id || null;
  return primary || null;
}

function refreshActiveVisualCards() {
  if (state.page !== "editor") return;
  document.querySelectorAll(".editor-preview .visual-card[data-visual-id]").forEach((node) => {
    node.classList.toggle("visual-card-active", node.dataset.visualId === state.activeVisualId);
  });
}

function setActiveVisualTarget(visual, options = {}) {
  const visualId = typeof visual === "string" ? visual : visual?.id;
  if (!visualId) return;
  state.activeVisualId = visualId;
  refreshActiveVisualCards();
  if (options.announce) {
    setStatus(options.message || "已选中当前图框，Ctrl+V 会粘贴到这里");
  }
}

function resolvePasteTargetVisual(module) {
  const selected = syncActiveVisualTarget(module);
  if (selected) {
    return selected;
  }
  const created = getOrCreatePrimaryVisual(module);
  state.activeVisualId = created.id;
  return created;
}

function isSignalColumnHidden(module) {
  return Boolean(module?.layout?.hide_signal);
}

function toggleSignalColumn(module, hidden) {
  module.layout = module.layout || {};
  if (hidden) {
    delete module.layout.hide_signal;
    rerenderEditor();
    markDirty("已恢复右侧文字区，记得保存");
    return;
  }

  if (!getPrimaryVisual(module)) {
    setStatus("当前没有左侧主视觉，不能删除右侧文字区");
    return;
  }

  module.layout.hide_signal = true;
  rerenderEditor();
  markDirty("已删除右侧文字区，图片区会自动扩张；记得保存");
}

function renderModuleSection(module, options) {
  const { editable, detailsOpen } = options;
  const layoutProfile = resolveModuleLayout(module, options);
  const section = el("section", `section-card ${layoutProfile.classes.join(" ")}`);
  section.dataset.layoutType = layoutProfile.layoutType;
  section.dataset.layoutProfile = layoutProfile.profile;
  section.dataset.density = layoutProfile.density;
  section.id = module.id;

  if (editable) {
    const removeModule = button("×", "floating-delete-btn section-delete-btn", (event) => {
      event.stopPropagation();
      confirmDeleteModule(module);
    });
    removeModule.title = "删除当前模块";
    removeModule.disabled = state.report.modules.length <= 1;
    section.append(removeModule);
  }

  const header = el("div", "section-head");
  const eyebrow = el("span", "eyebrow", `${module.label} · ${module.nav_title}`);
  const title = el("h2", "section-title", module.title);
  const statement = el("div", "statement-block", module.takeaway);
  const prompt = el("div", "prompt-line", module.question);

  if (!editable) {
    section.addEventListener("dblclick", (event) => {
      if (state.presentation.active) return;
      if (event.target.closest("a, button, summary, details")) return;
      window.location.href = buildEditorUrl(module.id);
    });
  }

  if (editable) {
    bindTextEdit(eyebrow, {
      label: "模块标签与导航标题",
      getValue: () => `${module.label} · ${module.nav_title}`,
      setValue: (value) => {
        const parts = value.split("·").map((item) => item.trim()).filter(Boolean);
        if (parts[0]) module.label = parts[0];
        if (parts[1]) module.nav_title = parts[1];
      },
      multiline: false,
      onSave: () => {
        rerenderEditor();
        markDirty("模块头信息已修改，记得保存");
      },
    });
    bindTextEdit(title, {
      label: "模块标题",
      getValue: () => module.title,
      setValue: (value) => {
        module.title = value;
      },
      multiline: false,
      onSave: () => {
        rerenderEditor();
        markDirty("标题已修改，记得保存");
      },
    });
    bindTextEdit(prompt, {
      label: "页内备注 / 讨论问题",
      getValue: () => module.question,
      setValue: (value) => {
        module.question = value;
      },
      multiline: true,
      onSave: () => {
        rerenderEditor();
        markDirty("页内备注已修改，记得保存");
      },
    });
    bindTextEdit(statement, {
      label: "右侧主句",
      getValue: () => module.takeaway,
      setValue: (value) => {
        module.takeaway = value;
      },
      multiline: true,
      onSave: () => {
        rerenderEditor();
        markDirty("右侧主句已修改，记得保存");
      },
    });
  }

  header.append(eyebrow, title);

  const stage = el("div", "section-stage");
  const mainVisual = layoutProfile.mainVisual;
  const asideVisuals = layoutProfile.asideVisuals;
  const showSignalColumn = layoutProfile.showSignalColumn;

  if (mainVisual) {
    stage.append(renderVisual(module, mainVisual, { editable }));
  }

  if (showSignalColumn) {
    const signalColumn = el("div", "signal-column");
    if (editable) {
      const removeSignal = button("×", "floating-delete-btn signal-delete-btn", (event) => {
        event.stopPropagation();
        toggleSignalColumn(module, false);
      });
      removeSignal.title = "删除右侧文字区";
      removeSignal.disabled = !mainVisual;
      signalColumn.append(removeSignal);
    }

    signalColumn.append(statement);

    if (editable && module.question) {
      signalColumn.append(prompt);
    }

    const keyPoints = extractKeyPoints(module);
    if (keyPoints.length) {
      if (editable && !Array.isArray(module.brief_points)) {
        module.brief_points = [...keyPoints];
      }
      signalColumn.append(renderPointList(keyPoints, module, { editable }));
    }

    const coreFormulas = (module.formulas || [])
      .filter((formula) => formula.role !== "support")
      .slice(0, layoutProfile.formulaLimit);
    if (coreFormulas.length) {
      signalColumn.append(renderFormulaStrip(coreFormulas, module, { editable }));
    }

    stage.append(signalColumn);
  }

  if (!mainVisual || !showSignalColumn) {
    stage.classList.add("single-column");
  }

  section.append(header, stage);

  if (asideVisuals.length) {
    const asideGrid = el("div", "aside-visual-grid");
    asideVisuals.forEach((visual) => asideGrid.append(renderVisual(module, visual, { editable })));
    section.append(asideGrid);
  }

  const details = renderDetailPanel(module, { editable, detailsOpen });
  if (details) {
    section.append(details);
  }

  return section;
}

function resolveModuleLayout(module, options = {}) {
  const layoutType = module.layout?.type || "default";
  const visibleVisuals = getVisibleVisuals(module);
  const mainVisual = visibleVisuals.find((visual) => visual.slot === "main") || visibleVisuals[0] || null;
  const asideVisuals = visibleVisuals.filter((visual) => visual !== mainVisual && visual.slot === "aside");
  const showSignalColumn = !isSignalColumnHidden(module) || !mainVisual;
  const coreFormulaCount = (module.formulas || []).filter((formula) => formula.role !== "support").length;
  const bodyCount = (module.body || []).length;
  const textWeight = measureModuleText(module);
  const densityScore = textWeight / 120 + bodyCount * 0.65 + coreFormulaCount * 1.25 + Math.max(0, visibleVisuals.length - 1) * 0.7;
  const density = densityScore >= 7 ? "heavy" : densityScore >= 4.2 ? "medium" : "light";
  const profile = chooseLayoutProfile(layoutType, mainVisual, coreFormulaCount);
  const editable = Boolean(options.editable);

  return {
    layoutType: cssToken(layoutType),
    profile,
    density,
    mainVisual,
    asideVisuals,
    showSignalColumn,
    formulaLimit: editable ? 2 : 1,
    classes: [
      `layout-${cssToken(layoutType)}`,
      `profile-${profile}`,
      `density-${density}`,
      mainVisual ? "has-main-visual" : "no-main-visual",
      showSignalColumn ? "has-signal-column" : "no-signal-column",
      asideVisuals.length ? "has-aside-visuals" : "no-aside-visuals",
      coreFormulaCount ? "has-core-formulas" : "no-core-formulas",
    ],
  };
}

function chooseLayoutProfile(layoutType, mainVisual, coreFormulaCount) {
  if (layoutType.includes("formula") || layoutType.includes("theorem") || coreFormulaCount >= 2) {
    return "formula-led";
  }
  if (
    layoutType.includes("progress") ||
    layoutType.includes("checklist") ||
    layoutType.includes("comparison") ||
    layoutType.includes("matrix") ||
    layoutType.includes("landscape") ||
    layoutType.includes("decision")
  ) {
    return "board-led";
  }
  if (mainVisual) {
    return "visual-led";
  }
  return "text-led";
}

function measureModuleText(module) {
  return [module.title, module.question, module.takeaway, ...(module.brief_points || [])]
    .map((item) => String(item || "").trim())
    .join("")
    .length;
}

function cssToken(value) {
  return String(value || "default")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default";
}

function getVisibleVisuals(module) {
  return (module.visuals || []).filter((visual) => visual.status !== "hidden");
}

function getPrimaryVisual(module) {
  const visuals = getVisibleVisuals(module);
  return visuals.find((visual) => visual.slot === "main") || visuals[0] || null;
}

function getAsideVisuals(module) {
  const visuals = getVisibleVisuals(module);
  const primary = getPrimaryVisual(module);
  return visuals.filter((visual) => visual !== primary && visual.slot === "aside");
}

function extractKeyPoints(module) {
  if (Array.isArray(module.brief_points) && module.brief_points.length) {
    return module.brief_points.filter((point) => String(point || "").trim());
  }
  const points = [];
  (module.body || []).forEach((block) => {
    candidatePointsFromText(block.content).forEach((point) => points.push(point));
  });
  if (!points.length) {
    candidatePointsFromText(module.takeaway || "").forEach((point) => points.push(point));
  }
  const unique = [];
  points.forEach((point) => {
    const normalized = point.replaceAll(" ", "");
    if (normalized && !unique.some((item) => item.replaceAll(" ", "") === normalized)) {
      unique.push(point);
    }
  });
  return unique;
}

function candidatePointsFromText(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const result = [];
  const major = clean.split(/[。！？!?]/).map((item) => item.trim()).filter(Boolean);
  major.forEach((sentence) => {
    const semi = sentence.split(/[；;]/).map((item) => item.trim()).filter(Boolean);
    const candidates = semi.length > 1 ? semi : [sentence];
    candidates.forEach((candidate) => {
      if (candidate) result.push(candidate);
    });
  });
  return result;
}

function renderPointList(points, module, options) {
  const wrap = el("div", "point-list-wrap");
  const list = el("ul", "point-list");
  points.forEach((point, index) => {
    const item = el("li", null, point);
    if (options.editable && Array.isArray(module.brief_points)) {
      bindTextEdit(item, {
        label: `要点 ${index + 1}`,
        getValue: () => module.brief_points[index] || "",
        setValue: (value) => {
          module.brief_points[index] = value;
        },
        multiline: true,
        onSave: () => {
          rerenderEditor();
          markDirty("要点已修改，记得保存");
        },
      });
    }
    list.append(item);
  });
  wrap.append(list);
  return wrap;
}

function renderFormulaStrip(formulas, module, options) {
  const strip = el("div", "formula-strip-wrap");
  strip.append(el("div", "mini-heading", "核心公式"));
  const row = el("div", "formula-strip");
  formulas.forEach((formula) => row.append(renderFormulaCard(formula, module, options)));
  strip.append(row);
  return strip;
}

function renderFormulaCard(formula, module, options) {
  const card = el("div", "formula-card");
  if (formula.caption) {
    const caption = el("div", "formula-caption", formula.caption);
    if (options.editable) {
      bindTextEdit(caption, {
        label: "公式标题",
        getValue: () => formula.caption || "",
        setValue: (value) => {
          formula.caption = value;
        },
        multiline: false,
        onSave: () => {
          rerenderEditor();
          markDirty("公式标题已修改，记得保存");
        },
      });
    }
    card.append(caption);
  }

  const math = el("div", "formula-math");
  renderFormulaDisplay(math, formula);
  if (options.editable) {
    bindTextEdit(math, {
      label: hasRenderableLatex(formula) ? "公式 LaTeX" : "公式展示文本",
      getValue: () => getFormulaEditorValue(formula),
      setValue: (value) => {
        setFormulaEditorValue(formula, value);
      },
      multiline: true,
      onSave: () => {
        rerenderEditor();
        markDirty("公式已修改，记得保存");
      },
    });
  }
  card.append(math);
  return card;
}

function renderFormulaDisplay(container, formula) {
  container.innerHTML = "";
  const latex = normalizeLatex(formula?.latex);

  if (latex) {
    container.dataset.formulaLatex = latex;
    container.dataset.formulaId = formula?.id || "";
    container.dataset.formulaState = "pending";
    renderFormulaLoadingState(container);
    return;
  }

  delete container.dataset.formulaLatex;
  delete container.dataset.formulaId;
  delete container.dataset.formulaState;
  container.classList.remove("formula-loading-state", "formula-error-state");

  if (Array.isArray(formula.display_lines) && formula.display_lines.length) {
    const wrap = el("div", "formula-lines");
    formula.display_lines.forEach((line) => {
      wrap.append(el("div", "formula-line", line));
    });
    container.append(wrap);
    return;
  }

  if (formula.display_text) {
    container.append(el("div", "formula-line", formula.display_text));
    return;
  }

  container.append(el("div", "formula-line", "公式暂未填写"));
}

function renderFormulaLoadingState(container) {
  container.innerHTML = "";
  container.classList.remove("formula-error-state");
  container.classList.add("formula-loading-state");
  container.append(el("div", "formula-placeholder", "正在编译公式..."));
}

function renderFormulaCompileError(container, latex, error, options = {}) {
  container.innerHTML = "";
  container.classList.remove("formula-loading-state");
  container.classList.add("formula-error-state");
  container.dataset.formulaState = "error";

  const title = el(
    "div",
    "formula-error-title",
    options.engineLoad ? "公式引擎加载失败" : "公式编译失败"
  );
  const message = el("div", "formula-error-message", formatFormulaError(error));
  container.append(title, message);

  if (options.hint) {
    container.append(el("div", "formula-error-hint", options.hint));
  }

  if (latex) {
    const source = document.createElement("pre");
    source.className = "formula-source";
    source.textContent = latex;
    container.append(source);
  }
  syncPresentationSlideScale();
}

function renderCompiledFormula(container, compiledNode) {
  container.innerHTML = "";
  container.classList.remove("formula-loading-state", "formula-error-state");
  container.dataset.formulaState = "ready";
  container.append(compiledNode);
  syncPresentationSlideScale();
}

function hasRenderableLatex(formula) {
  return Boolean(normalizeLatex(formula?.latex));
}

function normalizeLatex(value) {
  return String(value || "").replace(/\r\n?/g, "\n").trim();
}

function getFormulaEditorValue(formula) {
  if (hasRenderableLatex(formula)) {
    return normalizeLatex(formula.latex);
  }
  if (Array.isArray(formula.display_lines)) {
    return formula.display_lines.join("\n");
  }
  return formula.display_text || "";
}

function setFormulaEditorValue(formula, value) {
  if (hasRenderableLatex(formula) || (!Array.isArray(formula.display_lines) && !formula.display_text)) {
    formula.latex = value;
    delete formula.display_lines;
    delete formula.display_text;
    return;
  }

  if (Array.isArray(formula.display_lines)) {
    formula.display_lines = value
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    return;
  }

  formula.display_text = value;
}

function renderDetailPanel(module, options) {
  const detailBlocks = [...(module.body || [])];
  const supportFormulas = (module.formulas || []).filter((formula) => formula.role === "support");
  if (!detailBlocks.length && !supportFormulas.length) {
    return null;
  }

  const details = document.createElement("details");
  details.className = "detail-panel";
  details.open = Boolean(options.detailsOpen);

  const summary = document.createElement("summary");
  summary.className = "detail-summary";
  summary.textContent = options.editable ? "展开详细讲稿与 supporting formulas（双击可改）" : "展开详细讲稿与 supporting formulas";
  details.append(summary);

  const stack = el("div", "detail-stack");
  detailBlocks.forEach((block, index) => {
    const node = el("div", `detail-block detail-block-${block.type}`);
    node.textContent = block.content;
    if (options.editable) {
      bindTextEdit(node, {
        label: `正文块 ${index + 1}`,
        getValue: () => block.content,
        setValue: (value) => {
          block.content = value;
        },
        multiline: true,
        onSave: () => {
          rerenderEditor();
          markDirty("正文块已修改，记得保存");
        },
      });
    }
    stack.append(node);
  });

  if (supportFormulas.length) {
    const formulaWrap = el("div", "detail-formula-group");
    formulaWrap.append(el("div", "mini-heading", "Supporting formulas"));
    const formulaList = el("div", "formula-strip");
    supportFormulas.forEach((formula) => {
      formulaList.append(renderFormulaCard(formula, module, options));
    });
    formulaWrap.append(formulaList);
    stack.append(formulaWrap);
  }

  details.append(stack);
  return details;
}

function renderVisual(module, visual, options) {
  if (visual.status === "hidden") return null;

  const card = el("div", "visual-card");
  card.dataset.visualId = visual.id;
  if (options.editable && state.activeVisualId === visual.id) {
    card.classList.add("visual-card-active");
  }
  if (options.editable) {
    card.title = "点击选中这个图框；双击换图；Ctrl+V 会粘贴到当前选中的图框";
    card.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      setActiveVisualTarget(visual, { announce: true });
    });
    const removeVisual = button("×", "floating-delete-btn visual-delete-btn", (event) => {
      event.stopPropagation();
      deleteVisualFrame(module, visual);
    });
    removeVisual.title = "删除图框";
    card.append(removeVisual);
  }

  const media = el("div", "visual-media");
  if (visual.mode === "external_image" && visual.asset_path) {
    const figure = document.createElement("figure");
    figure.className = "image-figure";
    const img = document.createElement("img");
    img.src = visual.asset_path;
    img.alt = visual.alt_text || visual.id || "image";
    figure.append(img);
    media.append(figure);
  } else if (visual.mode === "placeholder") {
    media.append(renderPlaceholder(visual));
  } else {
    media.append(renderAutoVisual(module, visual));
  }

  if (options.editable) {
    bindVisualEdit(media, visual);
  }

  card.append(media);

  if (visual.caption) {
    const caption = el("div", "visual-caption", visual.caption);
    if (options.editable) {
      bindTextEdit(caption, {
        label: "图片说明",
        getValue: () => visual.caption || "",
        setValue: (value) => {
          visual.caption = value;
        },
        multiline: true,
        onSave: () => {
          rerenderEditor();
          markDirty("图片说明已修改，记得保存");
        },
      });
    }
    card.append(caption);
  }

  if (visual.note) {
    const note = el("div", "visual-note", visual.note);
    if (options.editable) {
      bindTextEdit(note, {
        label: "视觉备注",
        getValue: () => visual.note || "",
        setValue: (value) => {
          visual.note = value;
        },
        multiline: true,
        onSave: () => {
          rerenderEditor();
          markDirty("视觉备注已修改，记得保存");
        },
      });
    }
    card.append(note);
  }

  return card;
}

function deleteVisualFrame(module, visual) {
  if (isSignalColumnHidden(module) && getVisibleVisuals(module).length <= 1) {
    setStatus("当前模块只剩这一张主视觉；若要删图，请先恢复右侧文字区");
    return;
  }
  const primaryBeforeDelete = getPrimaryVisual(module);
  const wasPrimaryVisual = primaryBeforeDelete === visual;
  const visuals = module.visuals || [];
  const index = visuals.indexOf(visual);
  if (index < 0) return;
  visuals.splice(index, 1);
  module.visuals = visuals;
  if (state.activeVisualId === visual.id) {
    syncActiveVisualTarget(module);
  }
  rerenderEditor();
  markDirty(wasPrimaryVisual && !getPrimaryVisual(module) ? "主图框已删除，文字区域会自动展开；记得保存" : "图框已删除，记得保存");
}

function renderPlaceholder(visual) {
  return el("div", "placeholder-box", visual.placeholder_text || "[Placeholder]");
}

function renderAutoVisual(module, visual) {
  switch (visual.kind) {
    case "dual_cards_with_bridge":
      return renderDualCards();
    case "two_column_progress":
      return renderProgressBoard();
    case "structured_formula_flow":
      return renderFormulaFlow();
    case "horizontal_dataflow":
      return renderDataflow(visual.note);
    case "theorem_with_two_wings":
      return renderTheoremBridge();
    case "checklist_card":
      return renderChecklist();
    case "left_right_contrast":
      return renderContrastPanels();
    case "criteria_based_map":
      return renderCriteriaMap();
    case "table_or_matrix":
      return renderMatrix();
    case "statement_card":
      return renderStatement(module.takeaway);
    default:
      return renderPlaceholder(visual);
  }
}

function renderDualCards() {
  const root = el("div", "auto-visual dual-cards");
  root.append(
    infoCard("当前主线", ["核心判断逐渐清晰", "证据和结构正在合拢"]),
    el("div", "bridge-pill", "关键证据把两条线接起来"),
    infoCard("下一步机会", ["从案例上升到结构", "形成新的问题定义"])
  );
  return root;
}

function renderProgressBoard() {
  const root = el("div", "auto-visual progress-board");
  root.append(
    infoCard("已完成", ["核心结果已整理", "对比材料已补上", "演示样例已完成"]),
    infoCard("待补齐", ["统一数据接口", "补真实数据", "收口实验公平性"])
  );
  return root;
}

function renderFormulaFlow() {
  const root = el("div", "auto-visual flow-stack");
  root.append(
    infoCard("Vanilla update", ["先从 centralized NMF 更新式出发"]),
    infoCard("Row-wise split", ["把 X 和 W 按 client 做纵向分块"])
  );
  const row = el("div", "flow-row");
  row.append(
    infoCard("Local W update", ["每个 client 本地更新 Wi"]),
    infoCard("Global H update", ["server 只需块矩阵求和"])
  );
  root.append(row);
  return root;
}

function renderDataflow(note) {
  const root = el("div", "auto-visual dataflow");
  const steps = note && note.includes("->")
    ? note.split("->").map((item) => item.trim())
    : [
        "local secret",
        "polynomial encoding",
        "distributed shares",
        "local aggregation",
        "server reconstruction",
      ];
  steps.forEach((step) => {
    root.append(infoCard(step, []));
  });
  return root;
}

function renderTheoremBridge() {
  const root = el("div", "auto-visual theorem-bridge");
  root.append(
    infoCard("Corollary 1", ["Distance reconstruction", "δ = 2"]),
    infoCard("General theorem", ["One exact recovery principle", "m ≥ δD + 1"], "center"),
    infoCard("Corollary 2", ["Secure aggregation for NMF", "δ = 1"])
  );
  return root;
}

function renderChecklist() {
  const root = el("div", "auto-visual checklist-box");
  root.append(
    infoCard("Next actions", ["统一联邦数据划分接口", "补齐真实数据集结果"])
  );
  return root;
}

function renderContrastPanels() {
  const root = el("div", "auto-visual contrast-panels");
  root.append(
    infoCard("现有 federated clustering", ["往往会改原始优化器", "理论性质要重分析"]),
    infoCard("我们的目标", ["尽量对齐 centralized update", "尽量保留原始方法性质"])
  );
  return root;
}

function renderCriteriaMap() {
  const root = el("div", "auto-visual criteria-map");
  root.append(
    infoCard("Methods", ["NMF / ONMF", "k-means", "GMM"]),
    infoCard("Criteria", ["local-global split", "additive statistics", "secure aggregation"]),
    infoCard("Current status", ["主实例", "桥梁例子", "潜在扩展"])
  );
  return root;
}

function renderMatrix() {
  const root = el("div", "auto-visual");
  const table = document.createElement("table");
  table.className = "matrix-table";
  table.innerHTML = `
    <thead>
      <tr>
        <th>维度</th>
        <th>常见方法</th>
        <th>我们的关注点</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>是否改 optimizer</td>
        <td>经常改</td>
        <td>尽量不改</td>
      </tr>
      <tr>
        <td>是否保 centralized update</td>
        <td>不一定</td>
        <td>尽量对齐</td>
      </tr>
      <tr>
        <td>理论保证</td>
        <td>经验为主</td>
        <td>强调结构保证</td>
      </tr>
    </tbody>
  `;
  root.append(table);
  return root;
}

function renderStatement(text) {
  const root = el("div", "auto-visual statement-card");
  root.append(el("strong", null, "One-sentence close"), el("div", null, text));
  return root;
}

function infoCard(title, items, extraClass = "") {
  const card = el("div", `mini-card${extraClass ? ` ${extraClass}` : ""}`);
  card.append(el("strong", null, title));
  if (items.length) {
    card.append(list(items, "mini-list"));
  }
  return card;
}

function list(items, className) {
  const ul = el("ul", className);
  items.forEach((item) => ul.append(el("li", null, item)));
  return ul;
}

function bindTextEdit(node, config) {
  if (state.page !== "editor") return;
  node.classList.add("editable-target");
  node.dataset.editHint = config.multiline ? "双击修改长文本" : "双击修改";
  node.addEventListener("dblclick", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openTextEditor(config);
  });
}

function openTextEditor(config) {
  closeTextEditor();

  const backdrop = el("div", "inline-modal-backdrop");
  const modal = el("div", "inline-modal");
  modal.append(el("h3", null, config.label));

  const input = config.multiline ? document.createElement("textarea") : document.createElement("input");
  if (!config.multiline) input.type = "text";
  input.value = config.getValue() || "";
  modal.append(input);

  const actions = el("div", "inline-modal-actions");
  const cancel = button("取消", "btn-ghost", () => closeTextEditor());
  const save = button("保存修改", "btn", () => {
    config.setValue(input.value);
    closeTextEditor();
    config.onSave?.();
  });
  actions.append(cancel, save);
  modal.append(actions);
  backdrop.append(modal);

  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) {
      closeTextEditor();
    }
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeTextEditor();
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      save.click();
    }
  });

  document.body.append(backdrop);
  input.focus();
  if (input.select) input.select();
}

function closeTextEditor() {
  document.querySelector(".inline-modal-backdrop")?.remove();
}

function bindVisualEdit(node, visual) {
  if (state.page !== "editor") return;
  node.classList.add("editable-target", "editable-visual");
  node.dataset.editHint = "双击换图";
  node.addEventListener("dblclick", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await replaceVisualImage(visual);
  });
}

async function replaceVisualImage(visual) {
  try {
    const file = await pickImageFile();
    if (!file) return;
    setActiveVisualTarget(visual);
    setStatus("正在上传图片...");
    await applyImageBlobToVisual(visual, file, file.name || "image.png");
    markDirty("图片已替换，记得保存");
  } catch (error) {
    console.error(error);
    setStatus(`上传失败：${error.message}`);
  }
}

function bindEditorPasteImage() {
  if (state.pasteBound) return;
  state.pasteBound = true;
  document.addEventListener("paste", async (event) => {
    if (state.page !== "editor") return;
    if (event.target.closest?.(".inline-modal")) return;
    const file = findImageFileInClipboard(event.clipboardData);
    if (!file) return;
    const module = getActiveModule();
    if (!module) return;
    event.preventDefault();
    const visual = resolvePasteTargetVisual(module);
    setActiveVisualTarget(visual);
    setStatus("正在粘贴图片...");
    try {
      await applyImageBlobToVisual(visual, file, file.name || `pasted_${Date.now()}.png`);
      markDirty("已从粘贴板替换图片，记得保存");
    } catch (error) {
      console.error(error);
      setStatus(`粘贴失败：${error.message}`);
    }
  });
}

function findImageFileInClipboard(clipboardData) {
  const items = Array.from(clipboardData?.items || []);
  for (const item of items) {
    if (item.type?.startsWith("image/")) {
      return item.getAsFile();
    }
  }
  return null;
}

async function pasteVisualImageFromClipboard(visual) {
  if (!navigator.clipboard?.read) {
    setStatus("请先复制图片，然后在编辑页按 Ctrl+V 粘贴");
    return;
  }

  try {
    setActiveVisualTarget(visual);
    setStatus("正在读取粘贴板...");
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((entry) => entry.startsWith("image/"));
      if (!type) continue;
      const blob = await item.getType(type);
      await applyImageBlobToVisual(visual, blob, `pasted_${Date.now()}.${imageExtension(type)}`);
      markDirty("已从粘贴板替换图片，记得保存");
      return;
    }
    setStatus("粘贴板里没有图片");
  } catch (error) {
    console.error(error);
    setStatus("请先复制图片，然后在编辑页按 Ctrl+V 粘贴");
  }
}

async function applyImageBlobToVisual(visual, blob, filename) {
  const result = await uploadImageBlob(blob, filename);
  visual.mode = "external_image";
  visual.status = "ready";
  visual.asset_path = result.asset_path;
  visual.alt_text = visual.alt_text || filename;
  state.activeVisualId = visual.id;
  rerenderEditor();
}

function getOrCreatePrimaryVisual(module) {
  module.visuals = module.visuals || [];
  const existing = getPrimaryVisual(module);
  if (existing) {
    state.activeVisualId = existing.id;
    return existing;
  }
  const visual = createImagePlaceholderVisual("main", "双击上传图片，或直接 Ctrl+V 粘贴图片");
  module.visuals.push(visual);
  state.activeVisualId = visual.id;
  return visual;
}

function imageExtension(mimeType) {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

function textField(label, value, onInput) {
  const field = el("div", "field");
  const input = document.createElement("input");
  input.type = "text";
  input.value = value || "";
  input.addEventListener("input", (event) => onInput(event.target.value));
  field.append(el("label", null, label), input);
  return field;
}

function pickImageFile() {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.addEventListener("change", () => resolve(input.files?.[0] || null), { once: true });
    input.click();
  });
}

async function uploadFile(file) {
  return uploadImageBlob(file, file.name || "image.png");
}

async function uploadImageBlob(blob, filename) {
  const dataUrl = await fileToDataUrl(blob);
  return apiPost("/api/upload", {
    filename,
    dataUrl,
  });
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("Failed to read file."));
    reader.readAsDataURL(file);
  });
}

function queueMathTypeset() {
  const nonce = ++state.mathRenderNonce;
  const containers = Array.from(document.querySelectorAll(".formula-math[data-formula-latex]"));
  if (!containers.length) return;

  void (async () => {
    try {
      const mathJax = await ensureMathJax();
      if (nonce !== state.mathRenderNonce) return;
      await Promise.all(containers.map((container) => typesetFormulaContainer(container, mathJax, nonce)));
    } catch (error) {
      if (nonce !== state.mathRenderNonce) return;
      console.error("MathJax load failed", error);
      containers.forEach((container) => {
        renderFormulaCompileError(container, container.dataset.formulaLatex || "", error, {
          engineLoad: true,
          hint: "请优先检查本地 MathJax 资源是否存在；若仍使用 CDN，请检查当前网络可达性。",
        });
      });
    }
  })();
}

async function typesetFormulaContainer(container, mathJax, nonce) {
  const latex = container.dataset.formulaLatex || "";
  if (!latex) return;
  renderFormulaLoadingState(container);

  try {
    const compiled = await mathJax.tex2svgPromise(latex, { display: true });
    if (nonce !== state.mathRenderNonce || !container.isConnected) return;
    renderCompiledFormula(container, compiled);
  } catch (error) {
    if (nonce !== state.mathRenderNonce || !container.isConnected) return;
    console.error("Formula compilation failed", error);
    renderFormulaCompileError(container, latex, error);
  }
}

async function ensureMathJax() {
  if (window.MathJax?.tex2svgPromise) {
    state.mathJaxLoadError = null;
    return window.MathJax;
  }

  if (state.mathJaxPromise) {
    return state.mathJaxPromise;
  }

  window.MathJax = createMathJaxConfig();
  state.mathJaxPromise = (async () => {
    const source = await loadMathJaxFromKnownSources();
    state.mathJaxSource = source;
    const mathJax = window.MathJax;
    await mathJax.startup?.promise;
    if (!mathJax?.tex2svgPromise) {
      throw new Error("MathJax 已加载，但 tex2svgPromise 不可用。");
    }
    state.mathJaxLoadError = null;
    return mathJax;
  })().catch((error) => {
    state.mathJaxLoadError = error;
    state.mathJaxPromise = null;
    throw error;
  });

  return state.mathJaxPromise;
}

function createMathJaxConfig() {
  return {
    startup: { typeset: false },
    tex: {
      inlineMath: [["\\(", "\\)"]],
      displayMath: [["\\[", "\\]"]],
      processEscapes: true,
    },
    svg: { fontCache: "global" },
  };
}

async function loadMathJaxFromKnownSources() {
  let lastError = null;
  for (const source of MATHJAX_SOURCES) {
    try {
      await loadScript(source);
      return source;
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `MathJax 加载失败。已尝试：${MATHJAX_SOURCES.join(" , ")}。${formatFormulaError(lastError)}`
  );
}

function loadScript(source) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = source;
    script.defer = true;
    script.dataset.mathjaxLoader = "true";
    script.onload = () => resolve(source);
    script.onerror = () => {
      script.remove();
      reject(new Error(`无法加载脚本：${source}`));
    };
    document.head.append(script);
  });
}

function formatFormulaError(error) {
  const raw = error?.message || String(error || "Unknown error");
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || "未知错误";
}

function truncateText(text, limit) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit).trim()}…`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
