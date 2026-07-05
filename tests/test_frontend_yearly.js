const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const fullScript = fs.readFileSync("public/script.js", "utf8");
const styles = fs.readFileSync("public/styles.css", "utf8");
const source = fullScript.split("\ninit().catch")[0];
const sandbox = {
  console,
  window: { devicePixelRatio: 1, location: { reload() {} } },
  document: { getElementById() { return null; }, querySelectorAll() { return []; } },
  localStorage: { getItem() { return null; }, setItem() {} },
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  setInterval() {},
};
vm.createContext(sandbox);
vm.runInContext(`${source}\nthis.yearlyPeriodItems = yearlyPeriodItems; this.positionSummaryItems = positionSummaryItems; this.sortedPositionItems = sortedPositionItems; this.continuousPositionStreaks = continuousPositionStreaks; this.positionHistoryClipboardText = positionHistoryClipboardText; this.renderStockHistory = renderStockHistory; this.parseMoneyInput = parseMoneyInput; this.state = state;`, sandbox);

assert.ok(fullScript.includes('.classList.toggle("positions-route", route === "positions" || route === "stock" || route === "stockSearch")'));
assert.ok(fullScript.includes('drawChart(result.series, benchmark.series || [])'));
assert.ok(fullScript.includes('function drawSeriesLine'));
assert.ok(!fs.readFileSync("public/index.html", "utf8").includes('id="min-market-cap"'));
assert.ok(fs.readFileSync("public/index.html", "utf8").includes('id="min-revenue" type="text"'));
assert.ok(fs.readFileSync("public/index.html", "utf8").includes('id="start-year"'));
assert.ok(fs.readFileSync("public/index.html", "utf8").includes('value="2002"'));
assert.ok(fullScript.includes('startYear: Number($("start-year").value || 0) || null'));
assert.ok(fullScript.includes('minRevenue: parseMoneyInput($("min-revenue").value)'));
assert.ok(styles.includes(".workspace.positions-route .sidebar"));
assert.ok(fullScript.includes('window.location.hash.startsWith("#/positions/")'));
assert.ok(fullScript.includes('/api/stocks/${encodeURIComponent(ticker)}/history'));
assert.ok(fs.readFileSync("public/index.html", "utf8").includes('id="stock-view"'));
assert.ok(fs.readFileSync("public/index.html", "utf8").includes('id="stock-search-view"'));
assert.ok(fullScript.includes('function handleStockSearchSubmit'));
assert.ok(fullScript.includes('renderStockHistory(data, { targetId, title: options.title })'));
assert.strictEqual(sandbox.parseMoneyInput("1b"), 1_000_000_000);
assert.strictEqual(sandbox.parseMoneyInput("250m"), 250_000_000);
assert.strictEqual(sandbox.parseMoneyInput("2.5 b"), 2_500_000_000);
assert.strictEqual(sandbox.parseMoneyInput("1,200m"), 1_200_000_000);
assert.throws(() => sandbox.parseMoneyInput("abc"), /suffix/);
assert.throws(() => sandbox.parseMoneyInput("-1b"), /negative/);

const result = {
  startValue: 100,
  series: [
    {
      period: "2024-01",
      value: 101,
      available: 10,
      completed: 1,
      sample: [{ ticker: "AAPL", startPeriod: "2023-12", endPeriod: "2024-03" }],
    },
    {
      period: "2024-02",
      value: 102,
      available: 11,
      completed: 2,
      sample: [{ ticker: "AAPL", startPeriod: "2023-12", endPeriod: "2024-03" }],
    },
    {
      period: "2024-03",
      value: 103,
      available: 9,
      completed: 3,
      sample: [{ ticker: "AAPL", startPeriod: "2024-03", endPeriod: "2024-06" }],
    },
  ],
};

const years = sandbox.yearlyPeriodItems(result);
assert.strictEqual(years.length, 1);
assert.strictEqual(years[0].year, "2024");
assert.strictEqual(years[0].rows.length, 2);
assert.strictEqual(years[0].uniqueStocks, 1);
assert.ok(Math.abs(years[0].ownedPct - 1 / 11) < 0.000001);
assert.strictEqual(
  JSON.stringify(years[0].rows.map((row) => `${row.ticker}:${row.startPeriod}-${row.endPeriod}`)),
  JSON.stringify(["AAPL:2023-12-2024-03", "AAPL:2024-03-2024-06"]),
);
assert.strictEqual(years[0].available, 11);
assert.strictEqual(years[0].completed, 6);


const positionResult = {
  series: [
    {
      period: "2024-01",
      sample: [
        { ticker: "AAPL", companyName: "Apple", startPeriod: "2023-12", endPeriod: "2024-03", return: 0.1, marketCap: 3, revenue: 1 },
        { ticker: "MSFT", companyName: "Microsoft", startPeriod: "2024-01", endPeriod: "2024-02", return: 0.2, marketCap: 2, revenue: 1 },
      ],
    },
    {
      period: "2024-02",
      sample: [
        { ticker: "AAPL", companyName: "Apple", startPeriod: "2023-12", endPeriod: "2024-03", return: 0.1, marketCap: 3, revenue: 1 },
        { ticker: "MSFT", companyName: "Microsoft", startPeriod: "2024-02", endPeriod: "2024-03", return: -0.1, marketCap: 2, revenue: 1 },
      ],
    },
    {
      period: "2024-03",
      sample: [
        { ticker: "AAPL", companyName: "Apple", startPeriod: "2024-03", endPeriod: "2024-06", return: 0.05, marketCap: 4, revenue: 2 },
      ],
    },
  ],
};

const positions = sandbox.positionSummaryItems(positionResult);
assert.strictEqual(positions.length, 2);
assert.strictEqual(positions[0].ticker, "AAPL");
assert.strictEqual(positions[0].intervalCount, 2);
assert.strictEqual(positions[0].totalMonths, 6);
assert.strictEqual(positions[0].firstHeld, "2023-12");
assert.strictEqual(positions[0].lastHeld, "2024-06");
assert.strictEqual(positions[0].latestMarketCap, 4);
assert.ok(Math.abs(positions[0].compoundedReturn - 0.155) < 0.000001);
assert.ok(Math.abs(positions[0].cagr - 0.334025) < 0.000001);
assert.strictEqual(positions[1].ticker, "MSFT");
assert.strictEqual(positions[1].intervalCount, 2);
assert.strictEqual(positions[1].totalMonths, 2);


sandbox.state.positionSort = { key: "ticker", direction: "asc" };
const tickerAsc = sandbox.sortedPositionItems(positions);
assert.strictEqual(tickerAsc[0].ticker, "AAPL");
assert.strictEqual(tickerAsc[1].ticker, "MSFT");

sandbox.state.positionSort = { key: "ticker", direction: "desc" };
const tickerDesc = sandbox.sortedPositionItems(positions);
assert.strictEqual(tickerDesc[0].ticker, "MSFT");
assert.strictEqual(tickerDesc[1].ticker, "AAPL");

sandbox.state.positionSort = { key: "totalMonths", direction: "asc" };
const heldAsc = sandbox.sortedPositionItems(positions);
assert.strictEqual(heldAsc[0].ticker, "MSFT");
assert.strictEqual(heldAsc[1].ticker, "AAPL");

const copied = sandbox.positionHistoryClipboardText(tickerAsc);
const copiedLines = copied.split("\n");
assert.strictEqual(copiedLines[0], "Rank\tTicker\tCompany\tHeld Months\tHeld\tIntervals\tFirst Held\tLast Held\tCAGR\tCompounded Return\tLatest Market Cap\tLatest Revenue");
assert.ok(copiedLines[1].startsWith("1\tAAPL\tApple\t6\t6 mo\t2\t2023-12\t2024-06"));
assert.ok(copiedLines[2].startsWith("2\tMSFT\tMicrosoft\t2\t2 mo\t2\t2024-01\t2024-03"));

assert.ok(fullScript.includes('unique stocks'));
assert.ok(fullScript.includes('owned'));
assert.ok(fullScript.includes('of max available'));
assert.ok(fullScript.includes('unique active stocks'));
assert.ok(fullScript.includes('data-position-expand'));
assert.ok(fullScript.includes('href="#/positions/${encodeURIComponent(row.ticker)}"'));


const streaks = sandbox.continuousPositionStreaks([
  { ticker: "AAPL", startPeriod: "2024-03", endPeriod: "2024-06", return: 0.2, price: 10, nextPrice: 12, marketCap: 2, revenue: 1 },
  { ticker: "AAPL", startPeriod: "2023-12", endPeriod: "2024-03", return: 0.1, price: 9, nextPrice: 10, marketCap: 1, revenue: 1 },
  { ticker: "AAPL", startPeriod: "2024-09", endPeriod: "2024-12", return: -0.1, price: 15, nextPrice: 13.5, marketCap: 3, revenue: 2 },
]);
assert.strictEqual(streaks.length, 2);
assert.strictEqual(streaks[0].startPeriod, "2023-12");
assert.strictEqual(streaks[0].endPeriod, "2024-06");
assert.strictEqual(streaks[0].intervalCount, 2);
assert.strictEqual(streaks[0].totalMonths, 6);
assert.strictEqual(streaks[0].startPrice, 9);
assert.strictEqual(streaks[0].endPrice, 12);
assert.ok(Math.abs(streaks[0].compoundedReturn - 0.32) < 0.000001);
assert.strictEqual(streaks[1].startPeriod, "2024-09");
assert.strictEqual(streaks[1].endPeriod, "2024-12");
assert.strictEqual(streaks[1].intervalCount, 1);
