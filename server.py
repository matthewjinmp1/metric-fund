#!/usr/bin/env python3
import ast
import json
import math
import mimetypes
import os
import sqlite3
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse
from pathlib import Path as _UiPrefsPath
import ui_prefs
_UI_PREFS_PATH = _UiPrefsPath(__file__).resolve().parent / 'data/ui_prefs.json'


ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
DB_PATH = Path(
    os.environ.get(
        "FINANCIALS_DB",
        ROOT / "data" / "financials.db",
    )
)
START_VALUE = 100.0
APP_STARTED_AT = time.time()
SAVED_BACKTESTS_PATH = Path(
    os.environ.get("SAVED_BACKTESTS_PATH", ROOT / "data" / "saved_backtests.json")
)
_ROWS_CACHE = {"key": None, "rows": None}


DEFAULT_METRICS = [
    {"name": "ROA", "formula": "roa"},
    {"name": "ROE", "formula": "roe"},
    {"name": "FCF Margin", "formula": "fcf_margin"},
    {"name": "Gross Margin", "formula": "gross_margin"},
    {"name": "Debt / Assets", "formula": "debt_to_assets"},
]


class FormulaError(ValueError):
    pass


class Formula:
    ALLOWED_BINOPS = {
        ast.Add: lambda a, b: a + b,
        ast.Sub: lambda a, b: a - b,
        ast.Mult: lambda a, b: a * b,
        ast.Div: lambda a, b: a / b if b not in (0, None) else math.nan,
        ast.Pow: lambda a, b: a**b,
        ast.Mod: lambda a, b: a % b if b not in (0, None) else math.nan,
    }
    ALLOWED_UNARY = {
        ast.UAdd: lambda a: a,
        ast.USub: lambda a: -a,
    }

    def __init__(self, expression):
        self.expression = expression.strip()
        if not self.expression:
            raise FormulaError("Formula is empty.")
        self.tree = ast.parse(self.expression, mode="eval")
        self.names = sorted({node.id for node in ast.walk(self.tree) if isinstance(node, ast.Name)})
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.Expression, ast.BinOp, ast.UnaryOp, ast.Load, ast.Name, ast.Constant)):
                continue
            if isinstance(node, tuple(self.ALLOWED_BINOPS.keys())):
                continue
            if isinstance(node, tuple(self.ALLOWED_UNARY.keys())):
                continue
            raise FormulaError(f"Unsupported syntax: {type(node).__name__}")

    def evaluate(self, values):
        try:
            result = self._eval(self.tree.body, values)
            return result if is_number(result) else math.nan
        except (ZeroDivisionError, OverflowError, ValueError):
            return math.nan

    def _eval(self, node, values):
        if isinstance(node, ast.Constant):
            if isinstance(node.value, (int, float)):
                return float(node.value)
            raise FormulaError("Only numeric constants are allowed.")
        if isinstance(node, ast.Name):
            return number_or_nan(values.get(node.id))
        if isinstance(node, ast.BinOp):
            fn = self.ALLOWED_BINOPS.get(type(node.op))
            if not fn:
                raise FormulaError(f"Unsupported operator: {type(node.op).__name__}")
            left = self._eval(node.left, values)
            right = self._eval(node.right, values)
            if not is_number(left) or not is_number(right):
                return math.nan
            return fn(left, right)
        if isinstance(node, ast.UnaryOp):
            fn = self.ALLOWED_UNARY.get(type(node.op))
            if not fn:
                raise FormulaError(f"Unsupported operator: {type(node.op).__name__}")
            value = self._eval(node.operand, values)
            return fn(value) if is_number(value) else math.nan
        raise FormulaError(f"Unsupported expression: {type(node).__name__}")


def is_number(value):
    return isinstance(value, (int, float)) and math.isfinite(value)


def number_or_nan(value):
    if isinstance(value, bool) or value is None:
        return math.nan
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else math.nan
    try:
        return float(value)
    except (TypeError, ValueError):
        return math.nan


def json_safe(value):
    if isinstance(value, dict):
        return {key: json_safe(item) for key, item in value.items()}
    if isinstance(value, list):
        return [json_safe(item) for item in value]
    if isinstance(value, tuple):
        return [json_safe(item) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value



def period_month_index(period):
    try:
        year, month = str(period).split("-", 1)
        return int(year) * 12 + int(month)
    except (TypeError, ValueError):
        return None


def period_from_month_index(index):
    year, month_index = divmod(index - 1, 12)
    return f"{year:04d}-{month_index + 1:02d}"


def period_months(start_period, end_period):
    start = period_month_index(start_period)
    end = period_month_index(end_period)
    if start is None or end is None:
        return 0
    return max(0, end - start)


def get_periods(data):
    periods = data.get("period_end_date") or data.get("fiscal_quarter_key") or []
    return [str(period) for period in periods]


def get_value(data, key, index):
    value = data.get(key)
    if isinstance(value, list):
        if 0 <= index < len(value):
            return value[index]
        return math.nan
    return value


def period_values(data, index, base_keys):
    return {key: get_value(data, key, index) for key in base_keys}


def source_files():
    files = [Path(__file__).resolve()]
    if PUBLIC.exists():
        for suffix in ("*.html", "*.css", "*.js"):
            files.extend(PUBLIC.rglob(suffix))
    return sorted({path.resolve() for path in files if path.exists()})


def app_version():
    latest_mtime = max((path.stat().st_mtime for path in source_files()), default=APP_STARTED_AT)
    return f"{latest_mtime:.6f}"





def read_saved_backtests():
    if not SAVED_BACKTESTS_PATH.exists():
        return []
    try:
        data = json.loads(SAVED_BACKTESTS_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        raise ValueError(f"Saved backtests file is invalid JSON: {SAVED_BACKTESTS_PATH}")
    if not isinstance(data, list):
        raise ValueError("Saved backtests file must contain a list.")
    return data


def write_saved_backtests(records):
    SAVED_BACKTESTS_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = SAVED_BACKTESTS_PATH.with_suffix(".tmp")
    tmp_path.write_text(json.dumps(json_safe(records), indent=2, allow_nan=False), encoding="utf-8")
    tmp_path.replace(SAVED_BACKTESTS_PATH)


def public_saved_backtest(record, include_result=False):
    public = {
        "id": record.get("id"),
        "name": record.get("name"),
        "savedAt": record.get("savedAt"),
        "config": record.get("config"),
    }
    result = record.get("result") if isinstance(record, dict) else None
    if include_result:
        public["result"] = result
    else:
        public["resultSummary"] = {
            "finalValue": result.get("finalValue") if isinstance(result, dict) else None,
            "elapsedSeconds": result.get("elapsedSeconds") if isinstance(result, dict) else None,
            "periods": result.get("periods") if isinstance(result, dict) else None,
        }
    return public


def list_saved_backtests():
    records = read_saved_backtests()
    return sorted(
        [public_saved_backtest(record) for record in records if isinstance(record, dict)],
        key=lambda record: str(record.get("savedAt") or ""),
        reverse=True,
    )


def get_saved_backtest(record_id):
    for record in read_saved_backtests():
        if isinstance(record, dict) and record.get("id") == record_id:
            return public_saved_backtest(record, include_result=True)
    return None


def save_backtest_record(payload):
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    record = {
        "id": str(payload.get("id") or uuid.uuid4()),
        "name": str(payload.get("name") or "Saved backtest").strip() or "Saved backtest",
        "savedAt": str(payload.get("savedAt") or now),
        "config": payload.get("config") or {},
        "result": payload.get("result") or {},
    }
    records = [item for item in read_saved_backtests() if isinstance(item, dict) and item.get("id") != record["id"]]
    records.append(record)
    records.sort(key=lambda item: str(item.get("savedAt") or ""), reverse=True)
    write_saved_backtests(records)
    return public_saved_backtest(record, include_result=True)


def delete_saved_backtest(record_id):
    records = read_saved_backtests()
    remaining = [record for record in records if not (isinstance(record, dict) and record.get("id") == record_id)]
    if len(remaining) == len(records):
        return False
    write_saved_backtests(remaining)
    return True


def load_rows():
    if not DB_PATH.exists():
        raise FileNotFoundError(f"Financials DB not found: {DB_PATH}")
    stat = DB_PATH.stat()
    cache_key = (str(DB_PATH), stat.st_mtime_ns, stat.st_size)
    if _ROWS_CACHE["key"] == cache_key and _ROWS_CACHE["rows"] is not None:
        return _ROWS_CACHE["rows"]

    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            "select ticker, company_name, exchange, data_json from financials"
        ).fetchall()
    finally:
        conn.close()
    parsed = []
    for row in rows:
        try:
            data = json.loads(row["data_json"])
        except json.JSONDecodeError:
            continue
        parsed.append(
            {
                "ticker": row["ticker"],
                "company_name": row["company_name"],
                "exchange": row["exchange"],
                "data": data,
                "periods": get_periods(data),
            }
        )
    _ROWS_CACHE["key"] = cache_key
    _ROWS_CACHE["rows"] = parsed
    return parsed


def stock_price_history(ticker):
    requested = str(ticker or "").strip().upper()
    if not requested:
        return None
    for row in load_rows():
        if str(row["ticker"]).upper() != requested:
            continue
        data = row["data"]
        dividends = data.get("dividends") if isinstance(data.get("dividends"), list) else []
        history = []
        for index, period in enumerate(row["periods"]):
            price = number_or_nan(get_value(data, "period_end_price", index))
            dividend = number_or_nan(dividends[index] if index < len(dividends) else 0)
            revenue = number_or_nan(get_value(data, "revenue", index))
            market_cap = number_or_nan(get_value(data, "market_cap", index))
            history.append(
                {
                    "period": period,
                    "periodEndPrice": price if is_number(price) else None,
                    "dividend": dividend if is_number(dividend) else None,
                    "revenue": revenue if is_number(revenue) else None,
                    "marketCap": market_cap if is_number(market_cap) else None,
                }
            )
        return {
            "ticker": row["ticker"],
            "companyName": row["company_name"],
            "exchange": row["exchange"],
            "history": history,
        }
    return None


def metric_catalog(limit=1):
    if not DB_PATH.exists():
        raise FileNotFoundError(f"Financials DB not found: {DB_PATH}")
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        db_rows = conn.execute(
            "select data_json from financials order by ticker limit ?", (max(1, limit),)
        ).fetchall()
    finally:
        conn.close()
    rows = []
    for row in db_rows:
        try:
            data = json.loads(row["data_json"])
        except json.JSONDecodeError:
            continue
        rows.append({"data": data})
    keys = set()
    examples = {}
    for row in rows[: max(1, limit)]:
        data = row["data"]
        length = len(get_periods(data))
        sample_index = max(0, length - 1)
        for key, value in data.items():
            if isinstance(value, list):
                if value and any(is_number(number_or_nan(v)) for v in value):
                    keys.add(key)
                    examples.setdefault(key, get_value(data, key, sample_index))
            elif is_number(number_or_nan(value)):
                keys.add(key)
                examples.setdefault(key, value)
    return sorted(keys), examples


def compile_metrics(metrics):
    compiled = []
    for metric in metrics:
        name = str(metric.get("name", "")).strip()
        formula = str(metric.get("formula", "")).strip()
        if not name or not formula:
            continue
        compiled.append({"name": name, "formula": formula, "compiled": Formula(formula)})
    return compiled


def passes_conditions(values, conditions):
    for condition in conditions:
        metric = condition.get("metric")
        op = condition.get("operator")
        threshold = number_or_nan(condition.get("value"))
        value = number_or_nan(values.get(metric))
        if not is_number(value) or not is_number(threshold):
            return False
        if op == ">" and not value > threshold:
            return False
        if op == ">=" and not value >= threshold:
            return False
        if op == "<" and not value < threshold:
            return False
        if op == "<=" and not value <= threshold:
            return False
        if op == "==" and not value == threshold:
            return False
        if op == "!=" and not value != threshold:
            return False
    return True


def simulate_portfolio(intervals, available_start_counts, available_end_counts, snapshot_periods, include_samples=True, weight_by="equal"):
    by_start_period = {}
    by_exit_period = {}
    for interval in intervals:
        by_start_period.setdefault(interval["startPeriod"], []).append(interval)
        by_exit_period.setdefault(interval["endPeriod"], []).append(interval)

    portfolio_value = START_VALUE
    cash_value = START_VALUE
    position_values = {}
    active_by_ticker = {}
    previous_value = START_VALUE
    active_available_count = 0
    series = []
    month_indexes = [period_month_index(period) for period in snapshot_periods]
    month_indexes = [index for index in month_indexes if index is not None]
    periods = [period_from_month_index(index) for index in range(min(month_indexes), max(month_indexes) + 1)] if month_indexes else []
    for period in periods:
        completed = by_exit_period.get(period, [])
        active_available_count -= available_end_counts.get(period, 0)
        active_available_count += available_start_counts.get(period, 0)
        for interval in completed:
            ticker = interval["ticker"]
            active_interval = active_by_ticker.pop(ticker, None)
            if active_interval and position_values.get(ticker) is not None:
                position_values[ticker] *= 1 + interval["return"]

        for interval in by_start_period.get(period, []):
            active_by_ticker[interval["ticker"]] = interval
            position_values.setdefault(interval["ticker"], 0)

        total_value = cash_value + sum(position_values.values())
        active_tickers = sorted(active_by_ticker)
        if active_tickers:
            if weight_by == "marketCap":
                cap_weights = {
                    ticker: active_by_ticker[ticker].get("marketCap")
                    for ticker in active_tickers
                    if is_number(active_by_ticker[ticker].get("marketCap")) and active_by_ticker[ticker].get("marketCap") > 0
                }
                cap_sum = sum(cap_weights.values())
                if cap_sum > 0:
                    position_values = {ticker: total_value * (cap_weights.get(ticker, 0) / cap_sum) for ticker in active_tickers}
                else:
                    equal_value = total_value / len(active_tickers)
                    position_values = {ticker: equal_value for ticker in active_tickers}
            else:
                equal_value = total_value / len(active_tickers)
                position_values = {ticker: equal_value for ticker in active_tickers}
            cash_value = 0
        else:
            position_values = {}
            cash_value = total_value
        portfolio_value = total_value
        period_return = (portfolio_value / previous_value - 1) if previous_value else 0
        previous_value = portfolio_value
        point = {
            "period": period,
            "value": portfolio_value,
            "return": period_return,
            "holdings": len(active_tickers),
            "available": active_available_count,
            "completed": len(completed),
        }
        if include_samples:
            point["sample"] = [
                {
                    **active_by_ticker[ticker],
                    "positionValue": position_values.get(ticker, 0),
                }
                for ticker in active_tickers
            ]
            point["completedSample"] = completed[:20]
        series.append(point)

    return {
        "startValue": START_VALUE,
        "finalValue": portfolio_value if series else START_VALUE,
        "totalReturn": (portfolio_value / START_VALUE - 1) if series else 0,
        "periods": len(series),
        "series": series,
    }


def build_backtest(payload):
    started_at = time.perf_counter()
    user_metrics = payload.get("metrics") or DEFAULT_METRICS
    conditions = payload.get("conditions")
    if conditions is None:
        conditions = [{"metric": "ROA", "operator": ">", "value": 0.1}]
    min_revenue = float(payload.get("minRevenue") or 0)
    start_year = int(float(payload.get("startYear") or 0))
    metrics = compile_metrics(user_metrics)
    base_keys = set()
    for metric in metrics:
        base_keys.update(metric["compiled"].names)
    base_keys.update(["period_end_price", "dividends", "market_cap", "revenue"])

    rows = load_rows()
    available_start_counts = {}
    available_end_counts = {}
    strategy_intervals = []
    benchmark_intervals = []
    snapshot_periods = set()
    excluded = {
        "price": 0,
        "revenue": 0,
        "startYear": 0,
        "metricCondition": 0,
    }
    for row in rows:
        data = row["data"]
        prices = data.get("period_end_price")
        if not isinstance(prices, list) or len(prices) < 2:
            continue
        dividends = data.get("dividends") if isinstance(data.get("dividends"), list) else []
        for index, period in enumerate(row["periods"][:-1]):
            next_period = row["periods"][index + 1] if index + 1 < len(row["periods"]) else None
            period_year = int(str(period)[:4]) if str(period)[:4].isdigit() else 0
            if start_year and period_year < start_year:
                excluded["startYear"] += 1
                continue
            price = number_or_nan(get_value(data, "period_end_price", index))
            next_price = number_or_nan(get_value(data, "period_end_price", index + 1))
            dividend = number_or_nan(dividends[index + 1] if index + 1 < len(dividends) else 0)
            if not (is_number(price) and is_number(next_price)) or price <= 0 or next_price <= 0:
                excluded["price"] += 1
                continue
            revenue = number_or_nan(get_value(data, "revenue", index))
            if min_revenue and (not is_number(revenue) or revenue < min_revenue):
                excluded["revenue"] += 1
                continue
            market_cap = number_or_nan(get_value(data, "market_cap", index))
            total_return = ((next_price + (dividend if is_number(dividend) else 0)) / price) - 1
            months_held = period_months(period, next_period)
            if not is_number(total_return) or months_held <= 0:
                continue

            available_start_counts[period] = available_start_counts.get(period, 0) + 1
            available_end_counts[next_period] = available_end_counts.get(next_period, 0) + 1
            snapshot_periods.add(period)
            snapshot_periods.add(next_period)
            values = period_values(data, index, base_keys)
            metric_values = {}
            for metric in metrics:
                metric_values[metric["name"]] = metric["compiled"].evaluate(values)
            interval = {
                "ticker": row["ticker"],
                "companyName": row["company_name"],
                "exchange": row["exchange"],
                "startPeriod": period,
                "endPeriod": next_period,
                "return": total_return,
                "monthsHeld": months_held,
                "metrics": metric_values,
                "price": price,
                "nextPrice": next_price,
                "marketCap": market_cap if is_number(market_cap) else None,
                "revenue": revenue if is_number(revenue) else None,
            }
            benchmark_intervals.append(interval)
            if passes_conditions(metric_values, conditions):
                strategy_intervals.append(interval)
            else:
                excluded["metricCondition"] += 1

    strategy = simulate_portfolio(
        strategy_intervals,
        available_start_counts,
        available_end_counts,
        snapshot_periods,
        include_samples=True,
    )
    benchmark = simulate_portfolio(
        benchmark_intervals,
        available_start_counts,
        available_end_counts,
        snapshot_periods,
        include_samples=False,
    )

    return {
        "dbPath": str(DB_PATH),
        "metrics": [{"name": m["name"], "formula": m["formula"]} for m in metrics],
        "conditions": conditions,
        "filters": {
            "minRevenue": min_revenue,
            "startYear": start_year or None,
        },
        "startValue": START_VALUE,
        "finalValue": strategy["finalValue"],
        "totalReturn": strategy["totalReturn"],
        "periods": strategy["periods"],
        "elapsedSeconds": time.perf_counter() - started_at,
        "series": strategy["series"],
        "benchmark": {
            "name": "Benchmark",
            "description": "Equal-weight portfolio of stocks passing the revenue filter, with no metric conditions.",
            "finalValue": benchmark["finalValue"],
            "totalReturn": benchmark["totalReturn"],
            "periods": benchmark["periods"],
            "series": benchmark["series"],
        },
        "excluded": excluded,
        "notes": [
            "Event-driven equal-weight portfolio.",
            "A stock enters when a qualifying financial datapoint appears; its position value updates only when that stock reaches its next datapoint.",
            "The benchmark uses the same equal-weight portfolio mechanism, revenue filter, and start year but ignores metric conditions.",
            "When datapoints add or remove active holdings, the portfolio rebalances equally across the active qualifying positions; between datapoints, position values are carried forward.",
            "Returns include the next raw dividend in each stock interval.",
            "No delisting, liquidity, slippage, survivorship, or filing-lag adjustments yet.",
        ],
    }


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if ui_prefs.handle_get(self, _UI_PREFS_PATH):
            return
        parsed = urlparse(self.path)
        if parsed.path == "/api/metrics":
            self.send_json(self.handle_metrics())
            return
        if parsed.path == "/api/version":
            self.send_json({"version": app_version(), "startedAt": APP_STARTED_AT})
            return
        if parsed.path == "/api/saved-backtests":
            self.send_json({"backtests": list_saved_backtests()})
            return
        if parsed.path.startswith("/api/stocks/") and parsed.path.endswith("/history"):
            ticker = unquote(parsed.path.split("/")[3])
            history = stock_price_history(ticker)
            if history:
                self.send_json(history)
            else:
                self.send_json({"error": "Stock history not found."}, status=404)
            return
        if parsed.path.startswith("/api/saved-backtests/"):
            record = get_saved_backtest(unquote(parsed.path.rsplit("/", 1)[-1]))
            if record:
                self.send_json(record)
            else:
                self.send_json({"error": "Saved backtest not found."}, status=404)
            return
        path = parsed.path.lstrip("/") or "index.html"
        self.serve_static(path)

    def do_POST(self):
        if ui_prefs.handle_post(self, _UI_PREFS_PATH):
            return
        path = urlparse(self.path).path
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
            if path == "/api/backtest":
                self.send_json(build_backtest(payload))
                return
            if path == "/api/saved-backtests":
                self.send_json(save_backtest_record(payload), status=201)
                return
            self.send_error(404)
        except Exception as exc:
            self.send_json({"error": str(exc)}, status=400)

    def do_DELETE(self):
        path = urlparse(self.path).path
        if not path.startswith("/api/saved-backtests/"):
            self.send_error(404)
            return
        record_id = unquote(path.rsplit("/", 1)[-1])
        if delete_saved_backtest(record_id):
            self.send_json({"deleted": True})
        else:
            self.send_json({"error": "Saved backtest not found."}, status=404)

    def handle_metrics(self):
        keys, examples = metric_catalog(limit=8)
        return {
            "dbPath": str(DB_PATH),
            "baseMetrics": [{"name": key, "example": examples.get(key)} for key in keys],
            "defaultMetrics": DEFAULT_METRICS,
            "defaultConditions": [{"metric": "ROA", "operator": ">", "value": 0.1}],
        }

    def serve_static(self, path):
        target = (PUBLIC / path).resolve()
        if not str(target).startswith(str(PUBLIC.resolve())) or not target.exists():
            self.send_error(404)
            return
        content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, value, status=200):
        body = json.dumps(json_safe(value), allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} - {fmt % args}")


def main():
    port = int(os.environ.get("PORT", "3015"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Metric fund app running at http://127.0.0.1:{port}")
    print(f"Using financials DB: {DB_PATH}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Metric fund app stopping.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
