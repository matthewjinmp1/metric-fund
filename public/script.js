const state = {
  baseMetrics: [],
  customMetrics: [],
  conditions: [],
  result: null,
  savedBacktests: [],
  selectedPeriodIndex: null,
  yearlyItems: [],
  positionItems: [],
  positionSort: { key: "totalMonths", direction: "desc" },
  expandedPositionTicker: null,
  stockHistoryTicker: null,
  searchedStockTicker: null,
};

const starterMetricRevisions = new Map(
  [
    ["ROA", "net_income / total_assets", "roa"],
    ["ROE", "net_income / total_equity", "roe"],
    ["FCF Margin", "fcf / revenue", "fcf_margin"],
    ["Gross Margin", "gross_profit / revenue", "gross_margin"],
    ["Debt / Assets", "(st_debt + lt_debt) / total_assets", "debt_to_assets"],
  ].map(([name, oldFormula, newFormula]) => [`${name}:${oldFormula}`, newFormula]),
);

const $ = (id) => document.getElementById(id);

function formatNumber(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "-";
  const num = Number(value);
  if (Math.abs(num) >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(digits)}B`;
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(digits)}M`;
  if (Math.abs(num) >= 1_000) return `${(num / 1_000).toFixed(digits)}K`;
  return num.toFixed(digits);
}

function formatCount(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "0";
  return Number(value).toLocaleString();
}

function formatPct(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "-";
  return `${(Number(value) * 100).toFixed(1)}%`;
}

function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(Number(seconds))) return "-";
  const value = Number(seconds);
  if (value < 1) return `${Math.round(value * 1000)}ms`;
  return `${value.toFixed(2)}s`;
}

function parseMoneyInput(value) {
  const text = String(value || "").trim().toLowerCase().replace(/,/g, "");
  if (!text) return 0;
  const match = text.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([kmb])?$/);
  if (!match) throw new Error("Use a number, or suffix with m for millions or b for billions.");
  const amount = Number(match[1]);
  if (amount < 0) throw new Error("Min revenue cannot be negative.");
  const multiplier = { k: 1_000, m: 1_000_000, b: 1_000_000_000 }[match[2]] || 1;
  return amount * multiplier;
}

function loadSaved() {
  const saved = JSON.parse(localStorage.getItem("metricFundState") || "{}");
  state.customMetrics = saved.customMetrics || [];
  state.conditions = saved.conditions || [];
}

function saveState() {
  localStorage.setItem(
    "metricFundState",
    JSON.stringify({
      customMetrics: state.customMetrics,
      conditions: state.conditions,
    }),
  );
}

async function init() {
  startLiveReload();
  loadSaved();
  const res = await fetch("/api/metrics");
  const data = await res.json();
  state.baseMetrics = data.baseMetrics;
  if (!state.customMetrics.length) state.customMetrics = data.defaultMetrics;
  state.customMetrics = state.customMetrics.map((metric) => {
    const formula = starterMetricRevisions.get(`${metric.name}:${metric.formula}`);
    return formula ? { ...metric, formula } : metric;
  });
  if (!state.conditions.length) state.conditions = data.defaultConditions;
  saveState();
  renderBaseMetrics();
  renderCustomMetrics();
  renderConditions();
  $("run").addEventListener("click", runBacktest);
  $("add-metric").addEventListener("click", addMetric);
  $("add-condition").addEventListener("click", addCondition);
  $("save-backtest").addEventListener("click", saveCurrentBacktest);
  $("metric-search").addEventListener("input", renderBaseMetrics);
  $("period-list").addEventListener("click", handlePeriodClick);
  $("saved-backtests").addEventListener("click", handleSavedBacktestClick);
  $("position-history").addEventListener("click", handlePositionHistoryClick);
  $("copy-positions").addEventListener("click", copyPositionHistory);
  $("stock-search-form").addEventListener("submit", handleStockSearchSubmit);
  window.addEventListener("hashchange", renderRoute);
  await refreshSavedBacktests();
  renderRoute();
}

function currentRoute() {
  if (window.location.hash.startsWith("#/positions/")) return "stock";
  if (window.location.hash === "#/stocks") return "stockSearch";
  return window.location.hash === "#/positions" ? "positions" : "main";
}

function currentStockTicker() {
  if (!window.location.hash.startsWith("#/positions/")) return "";
  return decodeURIComponent(window.location.hash.slice("#/positions/".length)).trim().toUpperCase();
}

function renderRoute() {
  const route = currentRoute();
  document.querySelector(".workspace")?.classList.toggle("positions-route", route === "positions" || route === "stock" || route === "stockSearch");
  document.querySelectorAll("[data-view]").forEach((view) => {
    view.hidden = view.dataset.view !== route;
  });
  document.querySelectorAll("[data-route-link]").forEach((link) => {
    const isCurrent = link.dataset.routeLink === (route === "stock" ? "positions" : route);
    link.classList.toggle("selected", isCurrent);
    link.setAttribute("aria-current", isCurrent ? "page" : "false");
  });
  const ticker = currentStockTicker();
  $("page-title").textContent =
    route === "stock" ? `${ticker} History` : route === "positions" ? "Position History" : route === "stockSearch" ? "Stock Search" : "Build A Fund Rule";
  $("page-subtitle").textContent =
    route === "stock"
      ? "Period-end price and dividend history from the QuickFS data."
      : route === "positions"
        ? "Rank holdings across the whole backtest by total time held."
        : route === "stockSearch"
          ? "Look up any ticker and review its QuickFS price, dividend, revenue, and market cap history."
          : "Define metrics, filter stocks, and roll positions as each company reports new data.";
  $("run").hidden = route !== "main";
  if (route === "positions") renderPositionHistory();
  if (route === "stock") loadStockHistory(ticker);
  if (route === "stockSearch") renderStockSearch();
}

function handleStockSearchSubmit(event) {
  event.preventDefault();
  const ticker = $("stock-search-input").value.trim().toUpperCase();
  if (!ticker) return;
  $("stock-search-input").value = ticker;
  loadStockHistory(ticker, {
    targetId: "stock-search-history",
    cacheKey: "searchedStockTicker",
    title: `${ticker} Stock History`,
  });
}

function renderStockSearch() {
  const target = $("stock-search-history");
  if (!target) return;
  if (!target.dataset.loadedTicker) {
    target.innerHTML = '<div class="empty">Search for a ticker to see stock history.</div>';
  }
}

function setCopyStatus(message) {
  const status = $("copy-positions-status");
  if (!status) return;
  status.textContent = message;
  if (message) setTimeout(() => {
    if (status.textContent === message) status.textContent = "";
  }, 2500);
}

async function copyPositionHistory() {
  const text = positionHistoryClipboardText(sortedPositionItems(state.positionItems || []));
  if (!text) {
    setCopyStatus("Nothing to copy");
    return;
  }
  try {
    await writeClipboardText(text);
    setCopyStatus("Copied");
  } catch (error) {
    console.error(error);
    setCopyStatus("Copy failed");
  }
}

async function writeClipboardText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("Clipboard copy command failed.");
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`);
  return data;
}

async function listSavedBacktests() {
  const data = await requestJson("/api/saved-backtests");
  return data.backtests || [];
}

async function putSavedBacktest(record) {
  return requestJson("/api/saved-backtests", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(record),
  });
}

async function getSavedBacktest(id) {
  return requestJson(`/api/saved-backtests/${encodeURIComponent(id)}`);
}

async function deleteSavedBacktest(id) {
  return requestJson(`/api/saved-backtests/${encodeURIComponent(id)}`, { method: "DELETE" });
}

async function refreshSavedBacktests() {
  try {
    state.savedBacktests = await listSavedBacktests();
    renderSavedBacktests();
  } catch (error) {
    $("saved-backtests").innerHTML = `<div class="empty">Saved backtests unavailable: ${escapeHtml(error.message)}</div>`;
  }
}

function startLiveReload() {
  let activeVersion = null;
  let sawServerError = false;
  setInterval(async () => {
    try {
      const res = await fetch(`/api/version?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error("version check failed");
      const data = await res.json();
      if (activeVersion && (data.version !== activeVersion || sawServerError)) {
        window.location.reload();
        return;
      }
      activeVersion = data.version;
      sawServerError = false;
    } catch (_error) {
      sawServerError = true;
    }
  }, 1500);
}

function renderBaseMetrics() {
  const query = $("metric-search").value.trim().toLowerCase();
  const filtered = state.baseMetrics.filter((item) => item.name.toLowerCase().includes(query));
  $("base-metrics").innerHTML = filtered
    .map(
      (item) => `
        <button class="metric-item" title="Click to copy metric name" data-copy="${item.name}">
          <span class="metric-name">${item.name}</span>
          <span class="metric-example">example: ${formatExample(item.example)}</span>
        </button>
      `,
    )
    .join("");
  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", () => navigator.clipboard?.writeText(button.dataset.copy));
  });
}

function formatExample(value) {
  if (Array.isArray(value)) return "[...]";
  if (typeof value === "number") return formatNumber(value, 4);
  return value ?? "-";
}

function renderCustomMetrics() {
  $("custom-metrics").innerHTML = state.customMetrics
    .map(
      (metric, index) => `
        <div class="row">
          <input aria-label="Metric name" value="${escapeAttr(metric.name)}" data-metric-name="${index}" />
          <input aria-label="Metric formula" value="${escapeAttr(metric.formula)}" data-metric-formula="${index}" />
          <button class="icon" title="Remove metric" data-remove-metric="${index}">×</button>
        </div>
      `,
    )
    .join("");
  document.querySelectorAll("[data-metric-name]").forEach((input) => {
    input.addEventListener("input", () => {
      state.customMetrics[Number(input.dataset.metricName)].name = input.value;
      saveState();
      renderConditions();
    });
  });
  document.querySelectorAll("[data-metric-formula]").forEach((input) => {
    input.addEventListener("input", () => {
      state.customMetrics[Number(input.dataset.metricFormula)].formula = input.value;
      saveState();
    });
  });
  document.querySelectorAll("[data-remove-metric]").forEach((button) => {
    button.addEventListener("click", () => {
      state.customMetrics.splice(Number(button.dataset.removeMetric), 1);
      saveState();
      renderCustomMetrics();
      renderConditions();
    });
  });
}

function renderConditions() {
  const metricOptions = state.customMetrics
    .filter((metric) => metric.name.trim())
    .map((metric) => metric.name.trim());
  $("conditions").innerHTML = state.conditions
    .map(
      (condition, index) => `
        <div class="row condition-row">
          <select aria-label="Condition metric" data-condition-metric="${index}">
            ${metricOptions
              .map(
                (metric) =>
                  `<option value="${escapeAttr(metric)}" ${metric === condition.metric ? "selected" : ""}>${metric}</option>`,
              )
              .join("")}
          </select>
          <select aria-label="Condition operator" data-condition-operator="${index}">
            ${[">", ">=", "<", "<=", "==", "!="]
              .map((op) => `<option value="${op}" ${op === condition.operator ? "selected" : ""}>${op}</option>`)
              .join("")}
          </select>
          <input aria-label="Condition value" type="number" step="0.01" value="${escapeAttr(condition.value)}" data-condition-value="${index}" />
          <button class="icon" title="Remove condition" data-remove-condition="${index}">×</button>
        </div>
      `,
    )
    .join("");
  document.querySelectorAll("[data-condition-metric]").forEach((input) => {
    input.addEventListener("change", () => {
      state.conditions[Number(input.dataset.conditionMetric)].metric = input.value;
      saveState();
    });
  });
  document.querySelectorAll("[data-condition-operator]").forEach((input) => {
    input.addEventListener("change", () => {
      state.conditions[Number(input.dataset.conditionOperator)].operator = input.value;
      saveState();
    });
  });
  document.querySelectorAll("[data-condition-value]").forEach((input) => {
    input.addEventListener("input", () => {
      state.conditions[Number(input.dataset.conditionValue)].value = Number(input.value);
      saveState();
    });
  });
  document.querySelectorAll("[data-remove-condition]").forEach((button) => {
    button.addEventListener("click", () => {
      state.conditions.splice(Number(button.dataset.removeCondition), 1);
      saveState();
      renderConditions();
    });
  });
}

function addMetric() {
  state.customMetrics.push({ name: "New Metric", formula: "net_income / total_assets" });
  saveState();
  renderCustomMetrics();
  renderConditions();
}

function addCondition() {
  const metric = state.customMetrics[0]?.name || "ROA";
  state.conditions.push({ metric, operator: ">", value: 0 });
  saveState();
  renderConditions();
}

async function runBacktest() {
  $("run").disabled = true;
  $("run").textContent = "Running...";
  $("summary").textContent = "Scanning financials and building portfolio history...";
  state.selectedPeriodIndex = null;
  clearPeriodDetails();
  try {
    const res = await fetch("/api/backtest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        metrics: state.customMetrics,
        conditions: state.conditions,
        minRevenue: parseMoneyInput($("min-revenue").value),
        startYear: Number($("start-year").value || 0) || null,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Backtest failed.");
    state.result = data;
    $("save-backtest").disabled = false;
    $("save-name").value = defaultBacktestName();
    renderResult();
  } catch (error) {
    $("summary").innerHTML = `<span class="error">${escapeHtml(error.message)}</span>`;
    drawChart([]);
  } finally {
    $("run").disabled = false;
    $("run").textContent = "Run Backtest";
  }
}

function currentBacktestConfig() {
  return {
    metrics: state.customMetrics,
    conditions: state.conditions,
    minRevenue: parseMoneyInput($("min-revenue").value),
    startYear: Number($("start-year").value || 0) || null,
  };
}

function defaultBacktestName() {
  const condition = state.conditions[0];
  const metric = condition?.metric || "Backtest";
  const op = condition?.operator || "";
  const value = condition?.value ?? "";
  return `${metric} ${op} ${value}`.trim();
}

async function saveCurrentBacktest() {
  if (!state.result) return;
  const name = $("save-name").value.trim() || defaultBacktestName() || "Saved backtest";
  const savedAt = new Date().toISOString();
  const id = `${savedAt}-${Math.random().toString(16).slice(2)}`;
  await putSavedBacktest({
    id,
    name,
    savedAt,
    config: currentBacktestConfig(),
    result: state.result,
  });
  await refreshSavedBacktests();
}

async function handleSavedBacktestClick(event) {
  const loadButton = event.target.closest("[data-load-backtest]");
  if (loadButton) {
    await loadSavedBacktest(loadButton.dataset.loadBacktest);
    return;
  }
  const deleteButton = event.target.closest("[data-delete-backtest]");
  if (deleteButton) {
    await deleteSavedBacktest(deleteButton.dataset.deleteBacktest);
    await refreshSavedBacktests();
  }
}

async function loadSavedBacktest(id) {
  const record = await getSavedBacktest(id);
  if (!record) return;
  state.customMetrics = record.config?.metrics || state.customMetrics;
  state.conditions = record.config?.conditions || state.conditions;
  $("min-revenue").value = record.config?.minRevenue ?? $("min-revenue").value;
  $("start-year").value = record.config?.startYear ?? "";
  state.result = record.result;
  saveState();
  renderCustomMetrics();
  renderConditions();
  $("save-backtest").disabled = false;
  $("save-name").value = record.name;
  renderResult();
}

function renderSavedBacktests() {
  if (!state.savedBacktests.length) {
    $("saved-backtests").innerHTML = '<div class="empty">No saved backtests yet.</div>';
    return;
  }
  $("saved-backtests").innerHTML = state.savedBacktests
    .map(
      (record) => `
        <div class="saved-item">
          <div>
            <strong>${escapeHtml(record.name)}</strong>
            <span>${formatSavedDate(record.savedAt)} · ${formatNumber(record.resultSummary?.finalValue)} final · ${formatDuration(record.resultSummary?.elapsedSeconds)}</span>
          </div>
          <button class="ghost" data-load-backtest="${escapeAttr(record.id)}">Load</button>
          <button class="icon" title="Delete saved backtest" data-delete-backtest="${escapeAttr(record.id)}">×</button>
        </div>
      `,
    )
    .join("");
}

function formatSavedDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "saved";
  return date.toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function renderResult() {
  const result = state.result;
  $("summary").textContent = result.notes.join(" ");
  const benchmark = result.benchmark || {};
  $("stats").innerHTML = `
    <div class="stat"><strong>${formatNumber(result.finalValue)}</strong><span>metric fund final</span></div>
    <div class="stat"><strong>${formatPct(result.totalReturn)}</strong><span>metric fund return</span></div>
    <div class="stat"><strong>${formatNumber(benchmark.finalValue)}</strong><span>benchmark final</span></div>
    <div class="stat"><strong>${formatPct(benchmark.totalReturn)}</strong><span>benchmark return</span></div>
    <div class="stat"><strong>${result.periods}</strong><span>periods</span></div>
    <div class="stat"><strong>${formatDuration(result.elapsedSeconds)}</strong><span>backtest time</span></div>
  `;
  drawChart(result.series, benchmark.series || []);
  const yearlyItems = yearlyPeriodItems(result);
  state.yearlyItems = yearlyItems;
  state.positionItems = positionSummaryItems(result);
  renderPositionHistory();
  $("period-list").innerHTML = yearlyItems
    .map(
      ({ item, index, year, yearReturn, uniqueStocks, available, ownedPct }) =>
        `<div class="period-row">
          <button class="period-item" type="button" data-period-index="${index}" aria-pressed="false">
            <strong>${year}</strong>
            <span>${item.period}</span>
            <span>${formatCount(uniqueStocks)} unique stocks</span>
            <span>${formatPct(ownedPct)} owned</span>
            <span>${formatCount(available)} max available</span>
            <span>${formatPct(yearReturn)} year return</span>
          </button>
          <div class="detail inline-detail" data-period-detail-index="${index}"></div>
        </div>`,
    )
    .join("");
  selectPeriod(null);
}

function yearlyPeriodItems(result) {
  const byYear = new Map();
  let previousValue = result.startValue || 100;
  result.series.forEach((item, index) => {
    const year = String(item.period).slice(0, 4);
    const existing = byYear.get(year);
    const startValue = existing?.startValue ?? previousValue;
    const rowsByInterval = existing?.rowsByInterval || new Map();
    const uniqueTickers = existing?.uniqueTickers || new Set();
    (item.sample || []).forEach((row) => {
      const key = `${row.ticker}|${row.startPeriod}|${row.endPeriod}`;
      if (!rowsByInterval.has(key)) rowsByInterval.set(key, row);
      if (row.ticker) uniqueTickers.add(row.ticker);
    });
    byYear.set(year, {
      item,
      index,
      year,
      startValue,
      yearReturn: item.value / startValue - 1,
      rowsByInterval,
      uniqueTickers,
      uniqueStocks: uniqueTickers.size,
      ownedPct: Math.max(existing?.available || 0, item.available || 0) ? uniqueTickers.size / Math.max(existing?.available || 0, item.available || 0) : null,
      rows: [...rowsByInterval.values()].sort(compareHoldingRows),
      available: Math.max(existing?.available || 0, item.available || 0),
      completed: (existing?.completed || 0) + (item.completed || 0),
    });
    previousValue = item.value;
  });
  return [...byYear.values()];
}


function positionSummaryItems(result) {
  const byInterval = new Map();
  (result.series || []).forEach((item) => {
    (item.sample || []).forEach((row) => {
      const key = `${row.ticker}|${row.startPeriod}|${row.endPeriod}`;
      if (!byInterval.has(key)) byInterval.set(key, row);
    });
  });

  const byTicker = new Map();
  [...byInterval.values()].forEach((row) => {
    const ticker = row.ticker || "";
    const existing = byTicker.get(ticker) || {
      ticker,
      companyName: row.companyName || "",
      exchange: row.exchange || "",
      intervalCount: 0,
      totalMonths: 0,
      firstHeld: row.startPeriod,
      lastHeld: row.endPeriod,
      totalReturnFactor: 1,
      returnSum: 0,
      latestInterval: row,
      intervals: [],
    };
    const months = intervalMonths(row.startPeriod, row.endPeriod);
    existing.intervalCount += 1;
    existing.totalMonths += months;
    existing.firstHeld = minPeriod(existing.firstHeld, row.startPeriod);
    existing.lastHeld = maxPeriod(existing.lastHeld, row.endPeriod);
    existing.totalReturnFactor *= 1 + (Number.isFinite(row.return) ? row.return : 0);
    existing.returnSum += Number.isFinite(row.return) ? row.return : 0;
    existing.intervals.push(row);
    if (comparePeriods(row.endPeriod, existing.latestInterval?.endPeriod) > 0) {
      existing.latestInterval = row;
    }
    byTicker.set(ticker, existing);
  });

  return [...byTicker.values()]
    .map((item) => ({
      ...item,
      totalYears: item.totalMonths / 12,
      cagr: compoundedAnnualGrowthRate(item.totalReturnFactor, item.totalMonths),
      compoundedReturn: item.totalReturnFactor - 1,
      latestMarketCap: item.latestInterval?.marketCap,
      latestRevenue: item.latestInterval?.revenue,
      intervals: item.intervals.sort(compareHoldingRows),
    }))
    .sort((a, b) => b.totalMonths - a.totalMonths || String(a.ticker).localeCompare(String(b.ticker)));
}

async function loadStockHistory(ticker, options = {}) {
  const targetId = options.targetId || "stock-history";
  const cacheKey = options.cacheKey || "stockHistoryTicker";
  const target = $(targetId);
  if (!target || !ticker) return;
  if (state[cacheKey] === ticker && target.dataset.loadedTicker === ticker) return;
  state[cacheKey] = ticker;
  if (!options.targetId) $("stock-title").textContent = `${ticker} Stock History`;
  target.dataset.loadedTicker = "";
  target.innerHTML = '<div class="empty">Loading stock history...</div>';
  try {
    const data = await requestJson(`/api/stocks/${encodeURIComponent(ticker)}/history`);
    target.dataset.loadedTicker = ticker;
    renderStockHistory(data, { targetId, title: options.title });
  } catch (error) {
    target.innerHTML = `<div class="error">${escapeHtml(error.message)}</div>`;
  }
}

function stockHistoryHtml(data) {
  const rows = data.history || [];
  if (!rows.length) return '<div class="empty">No stock history found.</div>';
  return `
    <p class="stock-meta">${escapeHtml(data.companyName || "")} ${data.exchange ? `· ${escapeHtml(data.exchange)}` : ""}</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Period</th>
            <th>Period End Price</th>
            <th>Dividend</th>
            <th>Revenue</th>
            <th>Market Cap</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((row) => `
            <tr>
              <td>${escapeHtml(row.period)}</td>
              <td>${formatNumber(row.periodEndPrice)}</td>
              <td>${formatNumber(row.dividend)}</td>
              <td>${formatNumber(row.revenue)}</td>
              <td>${formatNumber(row.marketCap)}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderStockHistory(data, options = {}) {
  const target = $(options.targetId || "stock-history");
  if (!target) return;
  if (!options.targetId) $("stock-title").textContent = `${data.ticker} Stock History`;
  target.innerHTML = options.title ? `<h3 class="stock-result-title">${escapeHtml(options.title)}</h3>${stockHistoryHtml(data)}` : stockHistoryHtml(data);
}

function renderPositionHistory() {
  const target = $("position-history");
  if (!target) return;
  const rows = sortedPositionItems(state.positionItems || []);
  const copyButton = $("copy-positions");
  if (copyButton) copyButton.disabled = !rows.length;
  if (!rows.length) {
    target.innerHTML = '<div class="empty">No positions yet.</div>';
    return;
  }
  target.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Rank</th>
            <th>Periods</th>
            ${sortablePositionHeader("ticker", "Ticker")}
            ${sortablePositionHeader("companyName", "Company")}
            ${sortablePositionHeader("totalMonths", "Held")}
            ${sortablePositionHeader("intervalCount", "Intervals")}
            ${sortablePositionHeader("firstHeld", "First Held")}
            ${sortablePositionHeader("lastHeld", "Last Held")}
            ${sortablePositionHeader("cagr", "CAGR")}
            ${sortablePositionHeader("compoundedReturn", "Compounded Return")}
            ${sortablePositionHeader("latestMarketCap", "Latest Market Cap")}
            ${sortablePositionHeader("latestRevenue", "Latest Revenue")}
          </tr>
        </thead>
        <tbody>
          ${rows
            .map((row, index) => positionHistoryRowHtml(row, index))
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}


function handlePositionHistoryClick(event) {
  const sortButton = event.target.closest("[data-position-sort]");
  if (sortButton) {
    const key = sortButton.dataset.positionSort;
    state.positionSort = {
      key,
      direction: state.positionSort.key === key && state.positionSort.direction === "desc" ? "asc" : "desc",
    };
    renderPositionHistory();
    return;
  }
  const rowButton = event.target.closest("[data-position-expand]");
  if (!rowButton) return;
  const ticker = rowButton.dataset.positionExpand;
  state.expandedPositionTicker = state.expandedPositionTicker === ticker ? null : ticker;
  renderPositionHistory();
}


function positionHistoryClipboardText(rows) {
  if (!rows.length) return "";
  const headers = [
    "Rank",
    "Ticker",
    "Company",
    "Held Months",
    "Held",
    "Intervals",
    "First Held",
    "Last Held",
    "CAGR",
    "Compounded Return",
    "Latest Market Cap",
    "Latest Revenue",
  ];
  const body = rows.map((row, index) => [
    index + 1,
    row.ticker || "",
    row.companyName || "",
    row.totalMonths ?? "",
    formatHeldTime(row.totalMonths),
    row.intervalCount ?? "",
    row.firstHeld || "",
    row.lastHeld || "",
    finiteClipboardNumber(row.cagr),
    finiteClipboardNumber(row.compoundedReturn),
    finiteClipboardNumber(row.latestMarketCap),
    finiteClipboardNumber(row.latestRevenue),
  ]);
  return [headers, ...body].map((cells) => cells.map(tsvCell).join("\t")).join("\n");
}

function compoundedAnnualGrowthRate(totalReturnFactor, totalMonths) {
  const factor = Number(totalReturnFactor);
  const months = Number(totalMonths);
  if (!Number.isFinite(factor) || !Number.isFinite(months) || months <= 0) return 0;
  if (factor <= 0) return -1;
  return Math.pow(factor, 12 / months) - 1;
}

function finiteClipboardNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : "";
}

function tsvCell(value) {
  return String(value ?? "").replace(/[\t\r\n]+/g, " ").trim();
}

function positionHistoryRowHtml(row, index) {
  const isExpanded = state.expandedPositionTicker === row.ticker;
  return `
    <tr>
      <td>${index + 1}</td>
      <td><button class="link-button" type="button" data-position-expand="${escapeAttr(row.ticker)}" aria-expanded="${isExpanded}">Periods</button></td>
      <td><a class="link-button" href="#/positions/${encodeURIComponent(row.ticker)}">${escapeHtml(row.ticker)}</a></td>
      <td>${escapeHtml(row.companyName || "")}</td>
      <td>${formatHeldTime(row.totalMonths)}</td>
      <td>${formatCount(row.intervalCount)}</td>
      <td>${escapeHtml(row.firstHeld)}</td>
      <td>${escapeHtml(row.lastHeld)}</td>
      <td>${formatPct(row.cagr)}</td>
      <td>${formatPct(row.compoundedReturn)}</td>
      <td>${formatNumber(row.latestMarketCap)}</td>
      <td>${formatNumber(row.latestRevenue)}</td>
    </tr>
    ${isExpanded ? positionStreakDetailHtml(row) : ""}
  `;
}

function positionStreakDetailHtml(row) {
  const streaks = continuousPositionStreaks(row.intervals || []);
  return `
    <tr class="position-detail-row">
      <td colspan="12">
        <div class="position-detail">
          <table>
            <thead>
              <tr>
                <th>Continuous Period</th>
                <th>Held</th>
                <th>Intervals</th>
                <th>Compounded Return</th>
                <th>Avg Return</th>
                <th>Start Price</th>
                <th>End Price</th>
                <th>Latest Market Cap</th>
                <th>Latest Revenue</th>
              </tr>
            </thead>
            <tbody>
              ${streaks
                .map(
                  (streak) => `
                    <tr>
                      <td>${escapeHtml(streak.startPeriod)} to ${escapeHtml(streak.endPeriod)}</td>
                      <td>${formatHeldTime(streak.totalMonths)}</td>
                      <td>${formatCount(streak.intervalCount)}</td>
                      <td>${formatPct(streak.compoundedReturn)}</td>
                      <td>${formatPct(streak.averageReturn)}</td>
                      <td>${formatNumber(streak.startPrice)}</td>
                      <td>${formatNumber(streak.endPrice)}</td>
                      <td>${formatNumber(streak.latestMarketCap)}</td>
                      <td>${formatNumber(streak.latestRevenue)}</td>
                    </tr>
                  `,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </td>
    </tr>
  `;
}

function continuousPositionStreaks(intervals) {
  const sorted = [...intervals].sort(compareHoldingRows);
  const streaks = [];
  sorted.forEach((interval) => {
    const last = streaks[streaks.length - 1];
    if (!last || comparePeriods(interval.startPeriod, last.endPeriod) !== 0) {
      streaks.push(newPositionStreak(interval));
      return;
    }
    appendIntervalToStreak(last, interval);
  });
  return streaks;
}

function newPositionStreak(interval) {
  const returnValue = Number.isFinite(interval.return) ? interval.return : 0;
  return {
    startPeriod: interval.startPeriod,
    endPeriod: interval.endPeriod,
    intervalCount: 1,
    totalMonths: intervalMonths(interval.startPeriod, interval.endPeriod),
    totalReturnFactor: 1 + returnValue,
    returnSum: returnValue,
    averageReturn: returnValue,
    compoundedReturn: returnValue,
    startPrice: interval.price,
    endPrice: interval.nextPrice,
    latestMarketCap: interval.marketCap,
    latestRevenue: interval.revenue,
  };
}

function appendIntervalToStreak(streak, interval) {
  const returnValue = Number.isFinite(interval.return) ? interval.return : 0;
  streak.endPeriod = interval.endPeriod;
  streak.intervalCount += 1;
  streak.totalMonths += intervalMonths(interval.startPeriod, interval.endPeriod);
  streak.totalReturnFactor *= 1 + returnValue;
  streak.returnSum += returnValue;
  streak.averageReturn = streak.returnSum / streak.intervalCount;
  streak.compoundedReturn = streak.totalReturnFactor - 1;
  streak.endPrice = interval.nextPrice;
  streak.latestMarketCap = interval.marketCap;
  streak.latestRevenue = interval.revenue;
}

function sortablePositionHeader(key, label) {
  const isCurrent = state.positionSort.key === key;
  const direction = isCurrent ? state.positionSort.direction : "";
  const suffix = direction === "asc" ? " ↑" : direction === "desc" ? " ↓" : "";
  return `<th><button class="sort-button" type="button" data-position-sort="${escapeAttr(key)}" aria-sort="${isCurrent ? direction : "none"}">${escapeHtml(label)}${suffix}</button></th>`;
}

function sortedPositionItems(rows) {
  const { key, direction } = state.positionSort;
  const multiplier = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const primary = comparePositionValues(a[key], b[key]);
    if (primary) return primary * multiplier;
    return String(a.ticker || "").localeCompare(String(b.ticker || ""));
  });
}

function comparePositionValues(a, b) {
  const leftNumber = Number(a);
  const rightNumber = Number(b);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber - rightNumber;
  const periodCompare = comparePeriods(a, b);
  if (periodCompare) return periodCompare;
  return String(a ?? "").localeCompare(String(b ?? ""));
}

function formatHeldTime(months) {
  const value = Math.max(0, Number(months) || 0);
  if (value < 12) return `${value} mo`;
  const years = Math.floor(value / 12);
  const remainingMonths = value % 12;
  return remainingMonths ? `${years} yr ${remainingMonths} mo` : `${years} yr`;
}

function intervalMonths(startPeriod, endPeriod) {
  const start = parsePeriod(startPeriod);
  const end = parsePeriod(endPeriod);
  if (!start || !end) return 0;
  return Math.max(0, (end.year - start.year) * 12 + (end.month - start.month));
}

function parsePeriod(period) {
  const match = String(period || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]) };
}

function comparePeriods(a, b) {
  const left = parsePeriod(a);
  const right = parsePeriod(b);
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  return left.year - right.year || left.month - right.month;
}

function minPeriod(a, b) {
  return comparePeriods(a, b) <= 0 ? a : b;
}

function maxPeriod(a, b) {
  return comparePeriods(a, b) >= 0 ? a : b;
}

function compareHoldingRows(a, b) {
  return (
    String(a.ticker || "").localeCompare(String(b.ticker || "")) ||
    String(a.startPeriod || "").localeCompare(String(b.startPeriod || "")) ||
    String(a.endPeriod || "").localeCompare(String(b.endPeriod || ""))
  );
}

function yearlyItemForPeriodIndex(index) {
  return state.yearlyItems.find((item) => item.index === index);
}

function handlePeriodClick(event) {
  const button = event.target.closest("[data-period-index]");
  if (!button) return;
  const index = Number(button.dataset.periodIndex || 0);
  selectPeriod(state.selectedPeriodIndex === index ? null : index);
}

function selectPeriod(index) {
  const result = state.result;
  if (!result?.series?.length || index === null) {
    state.selectedPeriodIndex = null;
    document.querySelectorAll(".period-item").forEach((button) => {
      button.classList.remove("selected");
      button.setAttribute("aria-pressed", "false");
    });
    renderPeriodDetail(null);
    return;
  }
  const nextIndex = Math.max(0, Math.min(index, result.series.length - 1));
  state.selectedPeriodIndex = nextIndex;
  document.querySelectorAll(".period-item").forEach((button) => {
    const isSelected = Number(button.dataset.periodIndex) === nextIndex;
    button.classList.toggle("selected", isSelected);
    button.setAttribute("aria-pressed", String(isSelected));
  });
  renderPeriodDetail(nextIndex);
}

function clearPeriodDetails() {
  document.querySelectorAll("[data-period-detail-index]").forEach((detail) => {
    detail.innerHTML = "";
  });
}

function drawChart(series, benchmarkSeries = []) {
  const canvas = $("chart");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(600, Math.floor(rect.width * dpr));
  canvas.height = Math.floor(360 * dpr);
  ctx.scale(dpr, dpr);
  const width = canvas.width / dpr;
  const height = canvas.height / dpr;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#fbfcfb";
  ctx.fillRect(0, 0, width, height);
  const pad = { left: 54, right: 20, top: 18, bottom: 36 };
  const values = [...series, ...benchmarkSeries].map((item) => item.value);
  const min = Math.min(100, ...values);
  const max = Math.max(110, ...values);
  const x = (index) => pad.left + (index / Math.max(1, series.length - 1)) * (width - pad.left - pad.right);
  const y = (value) => pad.top + (1 - (value - min) / Math.max(1, max - min)) * (height - pad.top - pad.bottom);

  ctx.strokeStyle = "#dce3de";
  ctx.lineWidth = 1;
  for (let i = 0; i < 5; i += 1) {
    const yy = pad.top + (i / 4) * (height - pad.top - pad.bottom);
    ctx.beginPath();
    ctx.moveTo(pad.left, yy);
    ctx.lineTo(width - pad.right, yy);
    ctx.stroke();
    const label = max - (i / 4) * (max - min);
    ctx.fillStyle = "#66726a";
    ctx.font = "12px system-ui";
    ctx.fillText(formatNumber(label, 0), 10, yy + 4);
  }

  if (!series.length) {
    ctx.fillStyle = "#66726a";
    ctx.font = "14px system-ui";
    ctx.fillText("No data yet", pad.left, height / 2);
    return;
  }

  drawSeriesLine(ctx, benchmarkSeries, x, y, "#315f9f", 1.8);
  drawSeriesLine(ctx, series, x, y, "#176f5d", 2.5);

  ctx.fillStyle = "#1e2722";
  ctx.font = "12px system-ui";
  ctx.fillText("Metric fund", pad.left, pad.top + 8);
  ctx.fillStyle = "#315f9f";
  ctx.fillText("Benchmark", pad.left + 92, pad.top + 8);

  ctx.fillStyle = "#315f9f";
  const last = series[series.length - 1];
  ctx.beginPath();
  ctx.arc(x(series.length - 1), y(last.value), 4, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#66726a";
  ctx.font = "12px system-ui";
  ctx.fillText(series[0].period, pad.left, height - 12);
  ctx.textAlign = "right";
  ctx.fillText(last.period, width - pad.right, height - 12);
  ctx.textAlign = "left";
}

function drawSeriesLine(ctx, series, x, y, color, width) {
  if (!series.length) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  series.forEach((item, index) => {
    const px = x(index);
    const py = y(item.value);
    if (index === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();
}

function renderPeriodDetail(index) {
  const result = state.result;
  if (!result?.series?.length || index === null) {
    clearPeriodDetails();
    return;
  }
  clearPeriodDetails();
  const target = document.querySelector(`[data-period-detail-index="${index}"]`);
  if (!target) return;
  target.innerHTML = periodDetailHtml(index);
}

function periodDetailHtml(index) {
  const result = state.result;
  const item = result.series[index];
  const yearlyItem = yearlyItemForPeriodIndex(index);
  const rows = yearlyItem?.rows || item.sample || [];
  const heading = yearlyItem
    ? `${yearlyItem.year}: ${formatCount(yearlyItem.uniqueStocks)} unique active stocks (${formatPct(yearlyItem.ownedPct)} of max available), ${formatCount(yearlyItem.available)} max available stocks, ${formatCount(yearlyItem.completed)} intervals closed, year return ${formatPct(yearlyItem.yearReturn)}`
    : `${item.period}: ${formatCount(item.holdings)} active holdings from ${formatCount(item.available)} available stocks, ${formatCount(item.completed || 0)} intervals closed, monthly return ${formatPct(item.return)}`;
  return `
    <p>${heading}</p>
    <table>
      <thead>
        <tr>
          <th>Ticker</th>
          <th>Company</th>
          <th>Holding Period</th>
          <th>Return</th>
          <th>Price</th>
          <th>Market Cap</th>
          <th>Revenue</th>
          ${result.metrics.map((metric) => `<th>${escapeHtml(metric.name)}</th>`).join("")}
        </tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (row) => `
              <tr>
                <td>${escapeHtml(row.ticker)}</td>
                <td>${escapeHtml(row.companyName || "")}</td>
                <td>${escapeHtml(row.startPeriod)} to ${escapeHtml(row.endPeriod)}</td>
                <td>${formatPct(row.return)}</td>
                <td>${formatNumber(row.price)}</td>
                <td>${formatNumber(row.marketCap)}</td>
                <td>${formatNumber(row.revenue)}</td>
                ${result.metrics.map((metric) => `<td>${formatNumber(row.metrics[metric.name], 4)}</td>`).join("")}
              </tr>
            `,
          )
          .join("")}
      </tbody>
    </table>
  `;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value ?? "");
}

init().catch((error) => {
  document.body.innerHTML = `<main class="shell"><div class="error">${escapeHtml(error.message)}</div></main>`;
});
