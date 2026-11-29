"""
Validated analytics export for Amazon QuickSight (and anything else that reads CSV).

Same AnalyticsModel as the API and the Excel workbook, so the numbers cannot differ.
Writes five CSVs (events_flat is the one big table), QuickSight S3 manifests, and export_metadata.json with SHA-256 checksums.
Hard-fails (writes nothing) when a validation check fails. Optionally uploads to an EXISTING
private S3 bucket; it never creates AWS resources and never reads or stores access keys.
"""
from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

import pandas as pd

from . import model as M

SCHEMA_VERSION = "1.0"
PLACEHOLDER_BUCKET = "REPLACE_WITH_YOUR_BUCKET"
DEFAULT_PREFIX = "smartlogparser/"
TABLES = ("events_flat", "runs", "tool_summary", "alarm_summary", "run_parameter_benchmarks")

TABLE_DESCRIPTIONS = {
    "events_flat": "THE ONE BIG TABLE: one row per event with its run's attributes copied on. Start here; it needs no joins.",
    "runs": "One row per run (an uploaded or streamed log file): size, alarm/warning rates, health score, parse quality, time range.",
    "tool_summary": "One row per fab x tool x tool type: runs, events, alarm/warning rates, median events per run.",
    "alarm_summary": "One row per alarm code over warning/alarm/critical events: counts, runs, tools, first/last seen.",
    "run_parameter_benchmarks": "Long format, one row per run x tool type x parameter: the run's median compared with peer runs and the golden run.",
}

# Columns that are identifiers or codes. QuickSight MUST treat these as String (see docs/bi/AWS_QUICKSIGHT_SETUP.md).
STRING_COLUMNS = {
    "events_flat": ["event_id", "run_id", "filename", "source_format", "source_vendor", "run_status", "fab_id", "tool_id", "tool_type",
                    "chamber_id", "lot_id", "wafer_id", "recipe_name", "event_type", "severity", "alarm_code", "parameter", "unit",
                    "value_text", "parse_status"],
    "runs": ["run_id", "filename", "source_format", "source_vendor", "status", "tool_type", "tool_types"],
    "tool_summary": ["fab_id", "tool_id", "tool_type"],
    "alarm_summary": ["alarm_code", "worst_severity", "tool_types"],
    "run_parameter_benchmarks": ["run_id", "filename", "source_format", "tool_type", "parameter", "unit"],
}

COLUMN_DOCS: dict[str, tuple[str, str]] = {
    "event_id": ("string (ID)", "Application event id (events.id). An identifier: keep as String."),
    "run_status": ("string", "Status of the event's run in the application."),
    "run_is_golden": ("integer 0/1", "1 when the event's run is marked golden."),
    "run_uploaded_at": ("datetime (UTC)", "When the run was uploaded: yyyy-MM-dd HH:mm:ss."),
    "event_time": ("datetime", "Usable event timestamp; empty when missing, unparseable or year-less (syslog style)."),
    "chamber_id": ("string (ID)", "Chamber id or 'unassigned'."),
    "lot_id": ("string (ID)", "Lot id as logged (may have leading zeros): keep as String. Empty when absent."),
    "wafer_id": ("string (ID)", "Wafer id as logged: keep as String. Empty when absent."),
    "recipe_name": ("string", "Recipe name as logged."),
    "event_type": ("string", "PARAMETER_READING, ALARM, WARNING, STEP_START, ..."),
    "severity": ("string", "info, warning, alarm or critical."),
    "value_text": ("string", "The logged value exactly as text (numbers and non-numbers)."),
    "numeric_value": ("number", "value_text parsed as a number for PARAMETER_READING events; empty otherwise."),
    "events": ("integer", "Always 1. Sum it to count events (or use Count of event_id)."),
    "is_alarm": ("integer 0/1", "1 when severity is alarm or critical. Alarm rate = Sum(is_alarm) / Sum(events) x 100."),
    "is_warning": ("integer 0/1", "1 when severity is warning."),
    "is_numeric_reading": ("integer 0/1", "1 when numeric_value is present. Use it to filter before taking medians."),
    "parse_status": ("string", "ok, llm, partial, low_confidence ..."),
    "run_id": ("string (ID)", "Application run id, e.g. RUN_8910574FFA96. An identifier: keep as String."),
    "filename": ("string", "Uploaded file name."),
    "source_format": ("string", "Detected log format (csv, json, text, xml, kv, parquet, ...)."),
    "source_vendor": ("string", "Vendor label; 'unknown' when the parser could not tell."),
    "status": ("string", "Run status in the application (processing / completed / failed)."),
    "is_golden": ("integer 0/1", "1 when the run is marked as the golden (reference) run."),
    "needs_review": ("integer 0/1", "1 when the application flagged the run for review."),
    "uploaded_at": ("datetime (UTC)", "yyyy-MM-dd HH:mm:ss. Empty when unknown."),
    "tool_type": ("string", "etch, deposition, lithography, metrology ... or 'unassigned' (the app's _DEFAULT placeholder)."),
    "tool_types": ("string", "All assigned tool types in the run, joined with '|'."),
    "events": ("integer", "Actual rows in the events table for this run (reconciled with the stored counter)."),
    "alarm_events": ("integer", "Events with severity alarm or critical."),
    "warning_events": ("integer", "Events with severity warning."),
    "alarm_rate_pct": ("number 0-100", "alarm_events / events x 100. 0 when the run has no events."),
    "warning_rate_pct": ("number 0-100", "warning_events / events x 100."),
    "health_score": ("number 0-1", "1 - alarm_events / events (same formula as /api/bi/kpis)."),
    "parse_ok_events": ("integer", "Events whose parse_status is 'ok'."),
    "parse_ok_pct": ("number 0-100", "parse_ok_events / events x 100."),
    "low_confidence_events": ("integer", "Events whose parse_status is 'low_confidence'."),
    "numeric_readings": ("integer", "PARAMETER_READING events with a numeric value."),
    "distinct_parameters": ("integer", "Distinct parameter names in the run."),
    "distinct_tools": ("integer", "Distinct assigned tool ids (unassigned is not counted)."),
    "null_timestamp_events": ("integer", "Events with no usable timestamp (missing, unparseable, or year-less syslog)."),
    "time_start": ("datetime", "Earliest usable event time in the run."),
    "time_end": ("datetime", "Latest usable event time in the run."),
    "failed_events": ("integer", "Lines the parsers could not read at all (failed_events table)."),
    "drift_alerts": ("integer", "Golden-run drift alerts raised for the run."),
    "fab_id": ("string (ID)", "Fab id or 'unassigned'."),
    "tool_id": ("string (ID)", "Tool id or 'unassigned'. An identifier: keep as String."),
    "runs": ("integer", "Distinct runs."),
    "median_events_per_run": ("number", "Median of the per-run event counts for the group (median, not mean)."),
    "distinct_chambers": ("integer", "Distinct assigned chamber ids."),
    "alarm_code": ("string (code)", "Alarm code as logged, or '(no code)'. Codes can have leading zeros: keep as String."),
    "worst_severity": ("string", "Highest severity seen for the code: warning < alarm < critical."),
    "share_of_flagged_events_pct": ("number 0-100", "Share of all warning/alarm/critical events."),
    "tools": ("integer", "Distinct assigned tool ids that logged the code."),
    "first_seen": ("datetime", "Earliest usable timestamp for the code."),
    "last_seen": ("datetime", "Latest usable timestamp for the code."),
    "parameter": ("string", "Parameter name as parsed (e.g. rf_power)."),
    "unit": ("string", "Most common unit for the run/parameter; often empty because many logs carry no unit."),
    "readings": ("integer", "Numeric readings behind the median."),
    "run_median": ("number", "Median of this run's numeric readings for the parameter, in the log's native unit."),
    "run_min": ("number", "Minimum reading."),
    "run_max": ("number", "Maximum reading."),
    "peer_runs": ("integer", "Runs of the same tool type that have the parameter (this one included). 1 means no real peers: filter these out."),
    "peer_median": ("number", "Median of the per-run medians over the peer runs."),
    "delta_vs_peer_median_pct": ("number", "(run_median - peer_median) / |peer_median| x 100. Empty when the peer median is 0."),
    "peer_percentile": ("number 0-100", "Share of peer runs whose median is strictly below this run's."),
    "golden_median": ("number", "Median of the golden runs' medians for the same tool type and parameter. Empty when no golden run has it."),
    "delta_vs_golden_median_pct": ("number", "(run_median - golden_median) / |golden_median| x 100."),
}


class ExportValidationError(RuntimeError):
    pass


@dataclass
class ExportResult:
    out_dir: Path
    files: list[dict]
    metadata: dict


def _flag_to_int(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    for c in ("is_golden", "needs_review"):
        if c in df.columns:
            df[c] = df[c].astype(bool).astype("int64")
    return df


def build_tables(model: M.AnalyticsModel) -> dict[str, pd.DataFrame]:
    runs, ev = model.runs, model.events
    return {
        "events_flat": M.events_flat(runs, ev),
        "runs": _flag_to_int(M.runs_table(runs)),
        "tool_summary": M.tool_summary(runs, ev),
        "alarm_summary": M.alarm_summary(ev),
        "run_parameter_benchmarks": _flag_to_int(M.run_parameter_benchmarks(runs, ev)),
    }


def validate_tables(model: M.AnalyticsModel, tables: dict[str, pd.DataFrame]) -> list[dict]:
    """Hard gate: refuse to export if the tables disagree with each other or with the application's counters."""
    checks: list[dict] = []

    def add(name: str, ok: bool, detail: str = "") -> None:
        checks.append({"check": name, "passed": bool(ok), "detail": detail})

    flat, runs, tools, alarms, bench = (tables[t] for t in TABLES)
    ev = model.events
    flagged = int(ev["severity"].isin(["warning", "alarm", "critical"]).sum())
    add("there is something to export (at least one run)", len(runs) > 0, f"{len(runs)} runs")
    add("events_flat row count equals the events table", len(flat) == len(ev), f"{len(flat)} vs {len(ev)}")
    add("events_flat event_id unique", flat["event_id"].is_unique)
    add("events_flat is_alarm sums to the events table", int(flat["is_alarm"].sum()) == int(ev["is_alarm"].sum()))
    add("events_flat is_alarm sums to runs.csv alarm_events", int(flat["is_alarm"].sum()) == int(runs["alarm_events"].sum()))
    add("events_flat is_warning sums to runs.csv warning_events", int(flat["is_warning"].sum()) == int(runs["warning_events"].sum()))
    add("events_flat numeric readings equal the events table", int(flat["is_numeric_reading"].sum()) == int(ev["numeric_value"].count()))
    add("events_flat run ids are all in runs.csv", set(flat["run_id"]) <= set(runs["run_id"]))
    add("runs.csv row count equals model", len(runs) == len(model.runs), f"{len(runs)} vs {len(model.runs)}")
    add("runs.csv run_id unique", runs["run_id"].is_unique)
    add("runs.csv events sum to the events table", int(runs["events"].sum()) == len(ev), f"{int(runs['events'].sum())} vs {len(ev)}")
    add("runs.csv alarm_events sum to the events table", int(runs["alarm_events"].sum()) == int(ev["is_alarm"].sum()))
    add("runs.csv warning_events sum to the events table", int(runs["warning_events"].sum()) == int(ev["is_warning"].sum()))
    add("tool_summary events sum to the events table", int(tools["events"].sum()) == len(ev), f"{int(tools['events'].sum())} vs {len(ev)}")
    add("tool_summary alarm_events sum to runs.csv", int(tools["alarm_events"].sum()) == int(runs["alarm_events"].sum()))
    add("alarm_summary events sum to warning+alarm+critical events", int(alarms["events"].sum()) == flagged, f"{int(alarms['events'].sum())} vs {flagged}")
    add("alarm_summary alarm_events sum to runs.csv", int(alarms["alarm_events"].sum()) == int(runs["alarm_events"].sum()))
    add("run_parameter_benchmarks run ids are all in runs.csv", set(bench["run_id"]) <= set(runs["run_id"]))
    add("run_parameter_benchmarks readings sum to numeric readings", int(bench["readings"].sum()) == int(ev["numeric_value"].count()),
        f"{int(bench['readings'].sum())} vs {int(ev['numeric_value'].count())}")
    add("run_parameter_benchmarks has no duplicate run x tool type x parameter",
        not bench.duplicated(["run_id", "tool_type", "parameter"]).any())
    for t, df in tables.items():
        add(f"{t}.csv has no infinite values", not df.select_dtypes("number").isin([float("inf"), float("-inf")]).any().any())
    for r in M.reconcile(model):
        add("reconcile: " + r["check"], r["passed"], f"expected {r['expected']} actual {r['actual']}. {r.get('note', '')}".strip())
    bad = [x for x in checks if not x["passed"]]
    if bad:
        raise ExportValidationError("Export blocked by failed checks: " + "; ".join(f"{x['check']} ({x['detail']})" for x in bad))
    return checks


def manifest_for(bucket: str, prefix: str, filename: str) -> dict:
    """QuickSight S3 manifest. Format: https://docs.aws.amazon.com/quicksight/latest/user/supported-manifest-file-format.html"""
    prefix = prefix.strip("/")
    key = f"{prefix}/{filename}" if prefix else filename
    return {
        "fileLocations": [{"URIs": [f"s3://{bucket}/{key}"]}],
        "globalUploadSettings": {"format": "CSV", "delimiter": ",", "textqualifier": "\"", "containsHeader": "true"},
    }


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_exports(model: M.AnalyticsModel, out_dir: Path, *, bucket: str = "", prefix: str = DEFAULT_PREFIX,
                  now: Optional[datetime] = None) -> ExportResult:
    """Validate, then write. Nothing is written when validation fails."""
    tables = build_tables(model)
    checks = validate_tables(model, tables)
    out_dir = Path(out_dir)
    (out_dir / "manifests").mkdir(parents=True, exist_ok=True)
    now = now or datetime.now(timezone.utc)
    files = []
    for name in TABLES:
        p = out_dir / f"{name}.csv"
        tables[name].to_csv(p, index=False, encoding="utf-8", lineterminator="\n", float_format="%.10g")
        files.append({"table": name, "file": p.name, "rows": int(len(tables[name])), "columns": list(tables[name].columns),
                      "string_columns": STRING_COLUMNS[name], "bytes": p.stat().st_size, "sha256": _sha256(p),
                      "description": TABLE_DESCRIPTIONS[name]})
        mp = out_dir / "manifests" / f"{name}.manifest.json"
        mp.write_text(json.dumps(manifest_for(bucket or PLACEHOLDER_BUCKET, prefix, p.name), indent=2) + "\n", encoding="utf-8")
    meta = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": now.isoformat(timespec="seconds"),
        "source": model.source,
        "total_runs": int(len(model.runs)), "total_events": int(len(model.events)),
        "s3": {"bucket": bucket or None, "prefix": prefix, "note": None if bucket else "bucket not set; manifests contain a placeholder"},
        "validation": checks, "files": files,
    }
    (out_dir / "export_metadata.json").write_text(json.dumps(M.jsonable(meta), indent=2) + "\n", encoding="utf-8")
    return ExportResult(out_dir=out_dir, files=files, metadata=meta)


# --------------------------------------------------------------------------- #
# One .xlsx with every table (a DATA workbook; the formula-driven report is app/bi/excel.py)
# --------------------------------------------------------------------------- #

def write_data_workbook(model: M.AnalyticsModel, path: Path, now: Optional[datetime] = None) -> Path:
    """events_flat is the FIRST sheet (QuickSight reads one sheet per dataset). Static values, no formulas.
    Text cells are written as strings so a log value such as '=1+1' can never run as an Excel formula."""
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    tables = build_tables(model)
    validate_tables(model, tables)
    wb = Workbook()
    wb.remove(wb.active)
    head_fill = PatternFill("solid", fgColor="1F3864")
    for name in TABLES:
        df = tables[name]
        ws = wb.create_sheet(name)
        ws.append(list(df.columns))
        for cell in ws[1]:
            cell.font, cell.fill = Font(bold=True, color="FFFFFF"), head_fill
        for row in df.astype(object).where(df.notna(), None).itertuples(index=False, name=None):
            ws.append([v.item() if hasattr(v, "item") else v for v in row])
        for row in ws.iter_rows(min_row=2):
            for cell in row:
                if isinstance(cell.value, str):
                    cell.data_type = "s"          # never a formula, even if it starts with '='
        ws.freeze_panes = "A2"
        ws.auto_filter.ref = ws.dimensions
        for i, col in enumerate(df.columns, start=1):
            width = max([len(str(col))] + [len(str(v)) for v in df[col].head(200).tolist()])
            ws.column_dimensions[get_column_letter(i)].width = min(max(width + 2, 8), 40)
    readme = wb.create_sheet("README")
    now = now or datetime.now(timezone.utc)
    lines = [
        ["SmartLogParser BI data workbook"], [f"Generated {now.isoformat(timespec='seconds')} UTC from the application database "
         f"({len(model.runs):,} runs, {len(model.events):,} events)."], [],
        ["Static values only (no formulas). Every sheet comes from the same validated model, so totals agree across sheets."],
        ["For QuickSight: upload this file and choose the 'events_flat' sheet. See docs/bi/AWS_QUICKSIGHT_SETUP.md."], [],
        ["Sheet", "What it is"],
    ] + [[t, TABLE_DESCRIPTIONS[t]] for t in TABLES]
    for line in lines:
        readme.append(line)
    readme["A1"].font = Font(bold=True, size=14)
    readme.column_dimensions["A"].width = 28
    readme.column_dimensions["B"].width = 110
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)
    return path


# --------------------------------------------------------------------------- #
# Optional S3 sync (explicit, never automatic)
# --------------------------------------------------------------------------- #

class SyncError(RuntimeError):
    pass


def plan_sync(out_dir: Path, bucket: str, prefix: str) -> list[tuple[Path, str]]:
    prefix = prefix.strip("/")
    pre = f"{prefix}/" if prefix else ""
    items = [(out_dir / f"{t}.csv", f"{pre}{t}.csv") for t in TABLES]
    items += [(out_dir / "manifests" / f"{t}.manifest.json", f"{pre}manifests/{t}.manifest.json") for t in TABLES]
    items.append((out_dir / "export_metadata.json", f"{pre}export_metadata.json"))
    missing = [str(p) for p, _ in items if not p.exists()]
    if missing:
        raise SyncError("Run the export first; missing: " + ", ".join(missing))
    return items


def _code(e: Exception) -> str:
    return getattr(e, "response", {}).get("Error", {}).get("Code", "") if isinstance(getattr(e, "response", None), dict) else ""


def check_bucket_is_private(s3: Any, bucket: str) -> str:
    """Abort when the bucket is definitively NOT fully blocked from public access; warn when unknowable."""
    try:
        cfg = s3.get_public_access_block(Bucket=bucket)["PublicAccessBlockConfiguration"]
    except Exception as e:  # noqa: BLE001
        code = _code(e)
        if code == "NoSuchPublicAccessBlockConfiguration":
            raise SyncError(f"Bucket '{bucket}' has no Block Public Access configuration. Enable all four block settings first.") from e
        if code in ("AccessDenied", "AccessDeniedException", "403"):
            return "could not verify Block Public Access (s3:GetBucketPublicAccessBlock denied) - verify it yourself"
        raise
    off = [k for k in ("BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets") if not cfg.get(k)]
    if off:
        raise SyncError(f"Bucket '{bucket}' does not block public access ({', '.join(off)} is off). Refusing to upload.")
    return "Block Public Access: all four settings on"


def sync_to_s3(out_dir: Path, bucket: str, prefix: str, *, client_factory: Optional[Callable[[], Any]] = None,
               log: Callable[[str], None] = print) -> list[str]:
    """Upload to an existing bucket with SSE-S3 (put_object, files are small). Returns the s3:// URIs written."""
    if not bucket or bucket == PLACEHOLDER_BUCKET:
        raise SyncError("No bucket given. Set BI_S3_BUCKET or pass --bucket.")
    plan = plan_sync(Path(out_dir), bucket, prefix)
    s3 = client_factory() if client_factory else _default_s3()
    try:
        s3.head_bucket(Bucket=bucket)
    except Exception as e:  # noqa: BLE001
        raise SyncError(f"Cannot access bucket '{bucket}': {_code(e) or type(e).__name__}") from e
    log(check_bucket_is_private(s3, bucket))
    uris = []
    for path, key in plan:
        ctype = "text/csv" if path.suffix == ".csv" else "application/json"
        s3.put_object(Bucket=bucket, Key=key, Body=path.read_bytes(), ServerSideEncryption="AES256", ContentType=ctype)
        uris.append(f"s3://{bucket}/{key}")
        log(f"  uploaded s3://{bucket}/{key}")
    return uris


def _default_s3():
    try:
        import boto3
    except ImportError as e:
        raise SyncError("boto3 is not installed (pip install boto3)") from e
    return boto3.Session(profile_name=os.getenv("AWS_PROFILE") or None, region_name=os.getenv("AWS_REGION") or None).client("s3")


# --------------------------------------------------------------------------- #
# Schema document
# --------------------------------------------------------------------------- #

def schema_markdown(model: M.AnalyticsModel) -> str:
    tables = build_tables(model)
    L = ["# BI export data schema", "",
         f"Generated from the application database ({len(model.runs):,} runs, {len(model.events):,} events at generation time). "
         f"Schema version {SCHEMA_VERSION}.", "",
         "Every table is produced by `backend/app/bi/exports.py` from the same validated model as the web app and the Excel workbook.", ""]
    for t in TABLES:
        df = tables[t]
        L += [f"## {t}.csv", "", TABLE_DESCRIPTIONS[t], "", f"{len(df):,} rows x {len(df.columns)} columns at generation time.", "",
              "| Column | Type | QuickSight type | Definition |", "|---|---|---|---|"]
        for c in df.columns:
            typ, doc = COLUMN_DOCS.get(c, (_infer(df[c]), ""))
            qs = "**String**" if c in STRING_COLUMNS[t] else _qs_type(typ)
            L.append(f"| `{c}` | {typ} | {qs} | {doc} |")
        L.append("")
    L += ["## Notes for QuickSight", "",
          "* **Start with `events_flat`** (also the first sheet of `slp_bi_data.xlsx`): one row per event, no joins needed. "
          "Rates: create a calculated field `sum(is_alarm) / sum(events) * 100`. Do not Sum run-level columns from `runs` across events.",
          "* Identifier and code columns (`run_id`, `tool_id`, `fab_id`, `alarm_code`, ...) must be **String**. QuickSight's automatic "
          "'Change data type' step tends to convert numeric-looking columns to Integer; review it before saving the dataset.",
          "* Rates (`*_pct`) are percentages 0-100, not fractions. `health_score` is a 0-1 fraction.",
          "* `peer_runs = 1` rows in `run_parameter_benchmarks` have no real peers; filter them out of peer comparisons.",
          "* `unassigned` means the application stored its `_DEFAULT` placeholder (tool or chamber was not identified in the log).",
          "* Medians are used for skewed measures (events per run, parameter values). Do not replace them with averages in QuickSight."]
    return "\n".join(L) + "\n"


def _qs_type(typ: str) -> str:
    if typ.startswith("integer"):
        return "Integer"
    if typ.startswith("number"):
        return "Decimal"
    if typ.startswith("datetime"):
        return "Date"
    return "String"


def _infer(s: pd.Series) -> str:
    if pd.api.types.is_integer_dtype(s):
        return "integer"
    if pd.api.types.is_float_dtype(s):
        return "number"
    return "string"
