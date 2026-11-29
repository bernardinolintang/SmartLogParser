"""
Validated analytics model for the BI module (single source of truth).

Built from the application's own tables (runs, events, drift_alerts, failed_events).
Every number the API, the Excel workbook, the CSV exports and the QuickSight export
show comes from the frames built here.

Definitions (kept identical to the rest of the application):
  * alarm event   = events.severity in ('alarm', 'critical')   (same as ingestion / stream / runs routes)
  * warning event = events.severity == 'warning'
  * health_score  = round(1 - alarms / events, 3), 1.0 when a run has no events (same as /api/bi/kpis)

Skewed measures (events per run, parameter values, alarm rates across runs) are summarised with
MEDIANS, never averages. Plain rates and counts are not medians by nature.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

import numpy as np
import pandas as pd

UNASSIGNED = "unassigned"          # display value for the app's "_DEFAULT" / null / blank placeholder
NO_CODE = "(no code)"
VALID_SEVERITIES = ("info", "warning", "alarm", "critical")
ALARM_SEVERITIES = ("alarm", "critical")

RUN_COLUMNS = ["run_id", "filename", "source_format", "source_vendor", "uploaded_at", "status", "is_golden",
               "total_events", "alarm_count", "warning_count", "needs_review"]
EVENT_COLUMNS = ["id", "run_id", "timestamp", "fab_id", "tool_id", "tool_type", "chamber_id", "lot_id", "wafer_id",
                 "recipe_name", "event_type", "parameter", "value", "unit", "alarm_code", "severity", "parse_status"]
DRIFT_COLUMNS = ["run_id", "tool_id", "parameter", "baseline_value", "current_value", "pct_deviation", "severity"]

# Timestamp formats seen across the app's parsers (same list as app.routes.bi._parse_ts).
_TS_FORMATS = ("%Y-%b %d %H:%M:%S", "%b %d %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S",
               "%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S.%f")

FILTER_FIELDS = {"source_format": "source_format", "source_vendor": "source_vendor", "status": "status",
                 "tool_type": "tool_type", "golden": "is_golden"}
FILTER_LABELS = {"source_format": "Source format", "source_vendor": "Vendor", "status": "Run status",
                 "tool_type": "Tool type", "golden": "Golden run"}


class DataValidationError(RuntimeError):
    """The source data violates a hard rule; the BI module refuses to serve it."""


# --------------------------------------------------------------------------- #
# JSON helpers
# --------------------------------------------------------------------------- #

def jsonable(obj: Any) -> Any:
    """Recursively convert numpy/pandas values to JSON-safe python (NaN/inf/NaT -> None)."""
    if obj is None or obj is pd.NaT or obj is pd.NA:
        return None
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, (float, np.floating)):
        f = float(obj)
        return f if math.isfinite(f) else None
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, (pd.Timestamp, datetime)):
        return obj.isoformat()
    if isinstance(obj, Mapping):
        return {str(k): jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [jsonable(v) for v in obj]
    if isinstance(obj, np.ndarray):
        return [jsonable(v) for v in obj.tolist()]
    return obj


def _num(x: Any) -> Optional[float]:
    try:
        f = float(x)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _norm_text(s: pd.Series) -> pd.Series:
    """Strip; map '_DEFAULT' / blank / null to the UNASSIGNED label."""
    t = s.astype("string").str.strip()
    bad = t.isna() | (t == "") | (t == "_DEFAULT")
    return t.mask(bad, UNASSIGNED).astype(object)


def _opt_text(s: pd.Series) -> pd.Series:
    """Strip; blank -> None (for optional ids such as lot / wafer / alarm_code)."""
    t = s.astype("string").str.strip()
    return t.mask(t.isna() | (t == ""), None).astype(object)


def _parse_timestamps(raw: pd.Series) -> tuple[pd.Series, int, int]:
    """Best-effort parse of mixed-format timestamps -> (datetime series, n unparseable, n without a year)."""
    txt = raw.astype("string").str.strip()
    out = pd.Series(pd.NaT, index=raw.index, dtype="datetime64[ns]")
    todo = txt.notna() & (txt != "")
    for fmt in _TS_FORMATS:
        if not todo.any():
            break
        got = pd.to_datetime(txt[todo], format=fmt, errors="coerce")
        hit = got.notna()
        out.loc[got.index[hit]] = got[hit]
        todo = todo & out.isna()
    if todo.any():  # ISO 8601 variants (with zone) as a last resort
        got = pd.to_datetime(txt[todo], errors="coerce", utc=True, format="ISO8601")
        hit = got.notna()
        if hit.any():
            out.loc[got.index[hit]] = got[hit].dt.tz_localize(None)
    nonblank = txt.notna() & (txt != "")
    no_year = out.notna() & (out.dt.year == 1900)          # syslog style "Jul 15 12:00:00" carries no year
    out = out.mask(no_year)
    unparseable = int((nonblank & out.isna() & ~no_year).sum())
    return out, unparseable, int(no_year.sum())


# --------------------------------------------------------------------------- #
# Model
# --------------------------------------------------------------------------- #

@dataclass
class AnalyticsModel:
    runs: pd.DataFrame        # one row per run, with derived metrics (see _build_runs)
    events: pd.DataFrame      # validated, cleaned events
    drift: pd.DataFrame       # golden-run drift alerts
    source: dict              # provenance
    quality: dict             # data-quality findings measured at load
    reconciliation: list[dict] = field(default_factory=list)

    @property
    def is_empty(self) -> bool:
        return self.runs.empty

    def meta(self) -> dict:
        r = self.runs
        ev = self.events

        def opts(series: pd.Series) -> list[dict]:
            c = series.value_counts()
            return [{"value": k, "count": int(c[k])} for k in sorted(c.index, key=lambda k: (-c[k], str(k)))]

        tool_types = ev.groupby("tool_type")["run_id"].nunique()
        return jsonable({
            "total_runs": len(r), "total_events": len(ev), "source": self.source,
            "filters": {
                "source_format": opts(r["source_format"]), "source_vendor": opts(r["source_vendor"]),
                "status": opts(r["status"]),
                "tool_type": [{"value": k, "count": int(tool_types[k])} for k in
                              sorted(tool_types.index, key=lambda k: (-tool_types[k], str(k)))],
                "golden": [{"value": "golden", "count": int(r["is_golden"].sum())},
                           {"value": "not_golden", "count": int((~r["is_golden"]).sum())}],
            },
            "filter_labels": FILTER_LABELS,
            "metrics": METRIC_DEFINITIONS,
        })


METRIC_DEFINITIONS = [
    {"key": "alarm_rate_pct", "label": "Alarm rate", "unit": "%", "definition": "alarm events / events x 100 (alarm = severity alarm or critical)"},
    {"key": "warning_rate_pct", "label": "Warning rate", "unit": "%", "definition": "warning events / events x 100"},
    {"key": "health_score", "label": "Health score", "unit": "0-1", "definition": "1 - alarm events / events (same formula as /api/bi/kpis)"},
    {"key": "parse_ok_pct", "label": "Parse OK", "unit": "%", "definition": "events with parse_status 'ok' / events x 100"},
    {"key": "median_events_per_run", "label": "Median events per run", "unit": "events", "definition": "median, not mean: run sizes are skewed"},
    {"key": "median_value", "label": "Median parameter value", "unit": "native", "definition": "median of numeric PARAMETER_READING values"},
]


def build_model(runs_raw: pd.DataFrame, events_raw: pd.DataFrame, drift_raw: Optional[pd.DataFrame] = None,
                failed_by_run: Optional[Mapping[str, int]] = None, source: Optional[dict] = None) -> AnalyticsModel:
    """Validate raw table frames and derive the analytics model. Raises DataValidationError on hard failures."""
    drift_raw = drift_raw if drift_raw is not None else pd.DataFrame(columns=DRIFT_COLUMNS)
    for name, frame, cols in (("runs", runs_raw, RUN_COLUMNS), ("events", events_raw, EVENT_COLUMNS),
                              ("drift_alerts", drift_raw, DRIFT_COLUMNS)):
        missing = [c for c in cols if c not in frame.columns]
        if missing:
            raise DataValidationError(f"{name} data is missing required columns: {missing}")

    quality: dict = {"rules": []}

    # ---- runs: hard validation ----
    runs = runs_raw[RUN_COLUMNS].copy()
    if runs["run_id"].isna().any() or (runs["run_id"].astype(str).str.strip() == "").any():
        raise DataValidationError("runs.run_id contains missing values")
    runs["run_id"] = runs["run_id"].astype(str).str.strip()
    dup = runs["run_id"][runs["run_id"].duplicated()].unique().tolist()
    if dup:
        raise DataValidationError(f"runs.run_id is not unique: {dup[:5]}")
    for c in ("total_events", "alarm_count", "warning_count"):
        col = pd.to_numeric(runs[c], errors="coerce")
        if (col < 0).any():
            raise DataValidationError(f"runs.{c} has negative values")
        runs[c] = col.fillna(0).astype("int64")
    runs["is_golden"] = runs["is_golden"].fillna(False).astype(bool)
    runs["needs_review"] = runs["needs_review"].fillna(False).astype(bool)
    for c in ("source_format", "source_vendor", "status"):
        runs[c] = _norm_text(runs[c]).replace({UNASSIGNED: "unknown"})
    runs["uploaded_at"] = pd.to_datetime(runs["uploaded_at"], errors="coerce", utc=True).dt.tz_localize(None)

    # ---- events: hard validation + cleaning ----
    ev = events_raw[EVENT_COLUMNS].copy()
    ev["run_id"] = ev["run_id"].astype(str).str.strip()
    orphans = ~ev["run_id"].isin(set(runs["run_id"]))
    if orphans.any():
        raise DataValidationError(f"{int(orphans.sum())} events reference a run_id that is not in runs "
                                  f"(example: {ev.loc[orphans, 'run_id'].iloc[0]})")
    if ev["id"].duplicated().any():
        raise DataValidationError("events.id is not unique")
    sev = ev["severity"].astype("string").str.strip().str.lower()
    null_sev = int(sev.isna().sum() + (sev == "").sum())
    sev = sev.mask(sev.isna() | (sev == ""), "info")
    bad_sev = sorted(set(sev.unique()) - set(VALID_SEVERITIES))
    if bad_sev:
        raise DataValidationError(f"events.severity has unknown values: {bad_sev}")
    ev["severity"] = sev.astype(object)
    ev["is_alarm"] = ev["severity"].isin(ALARM_SEVERITIES)
    ev["is_warning"] = ev["severity"] == "warning"
    placeholder = {c: int(ev[c].astype("string").str.strip().isin(["_DEFAULT", ""]).sum() + ev[c].isna().sum())
                   for c in ("fab_id", "tool_id", "tool_type", "chamber_id")}
    for c in ("fab_id", "tool_id", "tool_type", "chamber_id"):
        ev[c] = _norm_text(ev[c])
    for c in ("lot_id", "wafer_id", "recipe_name", "unit", "alarm_code"):
        ev[c] = _opt_text(ev[c])
    ev["event_type"] = _norm_text(ev["event_type"]).replace({UNASSIGNED: "UNKNOWN"})
    ev["parse_status"] = _norm_text(ev["parse_status"]).replace({UNASSIGNED: "unknown"})
    ev["parameter"] = _opt_text(ev["parameter"])
    raw_value = ev["value"].astype("string").str.strip()
    num = pd.to_numeric(raw_value, errors="coerce").astype("float64")
    num[~np.isfinite(num)] = np.nan
    is_reading = (ev["event_type"] == "PARAMETER_READING") & ev["parameter"].notna()
    ev["numeric_value"] = num.where(is_reading)
    ev["ts"], unparseable_ts, no_year_ts = _parse_timestamps(ev["timestamp"])

    quality.update({
        "events_rows": len(ev), "runs_rows": len(runs),
        "placeholder_events": placeholder, "null_severity_defaulted_to_info": null_sev,
        "timestamp_missing": int((ev["timestamp"].astype("string").str.strip().fillna("") == "").sum()),
        "timestamp_unparseable": unparseable_ts, "timestamp_without_year": no_year_ts,
        "readings_total": int(is_reading.sum()),
        "readings_non_numeric": int((is_reading & num.isna()).sum()),
        "parse_status_counts": {k: int(v) for k, v in ev["parse_status"].value_counts().items()},
    })

    # ---- drift ----
    drift = drift_raw[DRIFT_COLUMNS].copy()
    drift["run_id"] = drift["run_id"].astype(str).str.strip()
    if (~drift["run_id"].isin(set(runs["run_id"]))).any():
        raise DataValidationError("drift_alerts reference a run_id that is not in runs")
    for c in ("tool_id",):
        drift[c] = _norm_text(drift[c])
    drift["severity"] = _norm_text(drift["severity"]).replace({UNASSIGNED: "info"})

    runs = _build_runs(runs, ev, drift, failed_by_run or {})
    quality["rules"] = _rule_checks(runs, ev, quality)
    recon = reconcile_counts(runs)
    return AnalyticsModel(runs=runs, events=ev, drift=drift, source=source or {"origin": "frames"},
                          quality=quality, reconciliation=recon)


def _modal(s: pd.Series) -> str:
    s = s[s != UNASSIGNED]
    return s.value_counts().index[0] if len(s) else UNASSIGNED


def _build_runs(runs: pd.DataFrame, ev: pd.DataFrame, drift: pd.DataFrame, failed_by_run: Mapping[str, int]) -> pd.DataFrame:
    """Add per-run derived metrics. `events` etc. are ACTUAL counts from the events table; the stored
    total_events / alarm_count / warning_count columns are kept as `stored_*` for reconciliation."""
    runs = runs.rename(columns={"total_events": "stored_total_events", "alarm_count": "stored_alarm_count",
                                "warning_count": "stored_warning_count"})
    g = ev.groupby("run_id")
    agg = pd.DataFrame({
        "events": g.size(),
        "alarm_events": g["is_alarm"].sum(),
        "warning_events": g["is_warning"].sum(),
        "parse_ok_events": g["parse_status"].apply(lambda s: int((s == "ok").sum())),
        "low_confidence_events": g["parse_status"].apply(lambda s: int((s == "low_confidence").sum())),
        "numeric_readings": g["numeric_value"].count(),
        "distinct_parameters": g["parameter"].nunique(),
        "distinct_tools": g["tool_id"].apply(lambda s: int(s[s != UNASSIGNED].nunique())),
        "tool_type": g["tool_type"].apply(_modal),
        "tool_types": g["tool_type"].apply(lambda s: "|".join(sorted(set(s[s != UNASSIGNED]))) or UNASSIGNED),
        "time_start": g["ts"].min(), "time_end": g["ts"].max(),
        "null_timestamp_events": g["ts"].apply(lambda s: int(s.isna().sum())),
    })
    runs = runs.merge(agg, left_on="run_id", right_index=True, how="left")
    for c in ("events", "alarm_events", "warning_events", "parse_ok_events", "low_confidence_events",
              "numeric_readings", "distinct_parameters", "distinct_tools", "null_timestamp_events"):
        runs[c] = runs[c].fillna(0).astype("int64")
    runs["tool_type"] = runs["tool_type"].fillna(UNASSIGNED)
    runs["tool_types"] = runs["tool_types"].fillna(UNASSIGNED)
    n = runs["events"].where(runs["events"] > 0)
    runs["alarm_rate_pct"] = (runs["alarm_events"] / n * 100).fillna(0.0)
    runs["warning_rate_pct"] = (runs["warning_events"] / n * 100).fillna(0.0)
    runs["parse_ok_pct"] = (runs["parse_ok_events"] / n * 100).fillna(0.0)
    runs["health_score"] = (1.0 - runs["alarm_events"] / n).fillna(1.0).round(3)
    runs["failed_events"] = runs["run_id"].map(lambda r: int(failed_by_run.get(r, 0))).astype("int64")
    runs["drift_alerts"] = runs["run_id"].map(drift.groupby("run_id").size()).fillna(0).astype("int64")
    return runs.sort_values(["uploaded_at", "run_id"], ascending=[False, True], na_position="last").reset_index(drop=True)


def _rule(rule: str, failed: int, status_if_failed: str, note: str, total: int) -> dict:
    return {"rule": rule, "rows_failed": int(failed), "rows_checked": int(total),
            "status": "pass" if failed == 0 else status_if_failed, "note": note}


def _rule_checks(runs: pd.DataFrame, ev: pd.DataFrame, q: dict) -> list[dict]:
    n_ev, n_run = len(ev), len(runs)
    return [
        _rule("run_id is unique and every event belongs to a run", 0, "fail", "Enforced at load: a violation stops the model from building.", n_run),
        _rule("severity is one of info / warning / alarm / critical", 0, "fail", "Enforced at load; blank severity is counted as info.", n_ev),
        _rule("blank severity", q["null_severity_defaulted_to_info"], "warn", "Counted as 'info'.", n_ev),
        _rule("timestamp present", q["timestamp_missing"], "warn", "Events without a timestamp are kept but cannot set a run's time range.", n_ev),
        _rule("timestamp parseable", q["timestamp_unparseable"], "warn", "Format not recognised; the event is kept without a parsed time.", n_ev),
        _rule("timestamp carries a year", q["timestamp_without_year"], "warn", "Syslog-style stamps have no year, so they are not used for time ranges.", n_ev),
        _rule("tool_id assigned (not '_DEFAULT')", q["placeholder_events"]["tool_id"], "warn", "Shown as 'unassigned' in every output.", n_ev),
        _rule("tool_type assigned (not '_DEFAULT')", q["placeholder_events"]["tool_type"], "warn", "Shown as 'unassigned' in every output.", n_ev),
        _rule("parameter readings have a numeric value", q["readings_non_numeric"], "warn", "Non-numeric readings are kept in events but excluded from medians.", q["readings_total"]),
        _rule("parse_status is 'ok'", int((ev["parse_status"] != "ok").sum()), "warn", "Low-confidence or partial parses; interpret their values with care.", n_ev),
        _rule("failed lines recorded", int(runs["failed_events"].sum()), "warn", "Lines the parsers could not read at all (failed_events table).", n_ev),
    ]


# --------------------------------------------------------------------------- #
# Reconciliation against the application's own stored counters
# --------------------------------------------------------------------------- #

def reconcile_counts(runs: pd.DataFrame) -> list[dict]:
    """The application stores total/alarm/warning counters on each run. Compare them with the real events."""
    def chk(name, expected, actual, note=""):
        return {"check": name, "expected": jsonable(expected), "actual": jsonable(actual),
                "passed": bool(expected == actual), "note": note}

    out = [chk("Run ids are unique", len(runs), int(runs["run_id"].nunique()))]
    for stored, actual, label in (("stored_total_events", "events", "total_events"),
                                  ("stored_alarm_count", "alarm_events", "alarm_count"),
                                  ("stored_warning_count", "warning_events", "warning_count")):
        bad = runs[runs[stored] != runs[actual]]
        out.append(chk(f"runs.{label} equals the number of matching rows in events", 0, int(len(bad)),
                       "Runs where the stored counter and the events table disagree."
                       + (f" First: {bad.iloc[0]['run_id']} (stored {int(bad.iloc[0][stored])}, actual {int(bad.iloc[0][actual])})" if len(bad) else "")))
    return out


def reconcile(model: AnalyticsModel) -> list[dict]:
    checks = list(model.reconciliation)
    checks.append({"check": "Events in the model equal events summed over runs", "expected": len(model.events),
                   "actual": int(model.runs["events"].sum()), "note": "",
                   "passed": len(model.events) == int(model.runs["events"].sum())})
    return checks


# --------------------------------------------------------------------------- #
# Filters and scoping
# --------------------------------------------------------------------------- #

@dataclass
class Filters:
    source_format: tuple = ()
    source_vendor: tuple = ()
    status: tuple = ()
    tool_type: tuple = ()
    golden: tuple = ()          # subset of ('golden', 'not_golden')

    @classmethod
    def from_mapping(cls, m: Optional[Mapping[str, Any]]) -> "Filters":
        m = m or {}
        unknown = sorted(set(m) - set(FILTER_FIELDS))
        if unknown:
            raise ValueError(f"Unknown filter(s): {unknown}. Allowed: {sorted(FILTER_FIELDS)}")
        kw = {}
        for key in FILTER_FIELDS:
            v = m.get(key) or ()
            if isinstance(v, str):
                v = (v,)
            if not isinstance(v, (list, tuple, set)):
                raise ValueError(f"Filter '{key}' must be a list of strings")
            v = tuple(str(x) for x in v)
            if len(v) > 50:
                raise ValueError(f"Filter '{key}' has too many values (max 50)")
            if key == "golden":
                bad = sorted(set(v) - {"golden", "not_golden"})
                if bad:
                    raise ValueError("golden filter values must be 'golden' or 'not_golden'")
            kw[key] = v
        return cls(**kw)

    def to_dict(self) -> dict:
        return {k: list(getattr(self, k)) for k in FILTER_FIELDS if getattr(self, k)}

    def is_empty(self) -> bool:
        return not any(getattr(self, k) for k in FILTER_FIELDS)

    def describe(self) -> list[str]:
        return [f"{FILTER_LABELS[k]}: " + ", ".join(getattr(self, k)) for k in FILTER_FIELDS if getattr(self, k)]


def scope(model: AnalyticsModel, f: Optional[Filters] = None) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """(runs, events, drift) restricted to the runs that match the filters."""
    runs = model.runs
    if f is not None and not f.is_empty():
        mask = pd.Series(True, index=runs.index)
        for key in ("source_format", "source_vendor", "status"):
            vals = getattr(f, key)
            if vals:
                mask &= runs[key].isin(list(vals))
        if f.golden and set(f.golden) != {"golden", "not_golden"}:
            mask &= runs["is_golden"] if f.golden == ("golden",) else ~runs["is_golden"]
        if f.tool_type:
            ids = set(model.events.loc[model.events["tool_type"].isin(list(f.tool_type)), "run_id"])
            mask &= runs["run_id"].isin(ids)
        runs = runs[mask]
    ids = set(runs["run_id"])
    return runs, model.events[model.events["run_id"].isin(ids)], model.drift[model.drift["run_id"].isin(ids)]


# --------------------------------------------------------------------------- #
# Tables (used by the API, Excel, CSV and QuickSight exports)
# --------------------------------------------------------------------------- #

def _pct(part: float, whole: float) -> float:
    return float(part / whole * 100) if whole else 0.0


def runs_table(runs: pd.DataFrame) -> pd.DataFrame:
    """One row per run (export frame). Stored counters are dropped: `events` etc. are the reconciled values."""
    cols = ["run_id", "filename", "source_format", "source_vendor", "status", "is_golden", "needs_review", "uploaded_at",
            "tool_type", "tool_types", "events", "alarm_events", "warning_events", "alarm_rate_pct", "warning_rate_pct",
            "health_score", "parse_ok_events", "parse_ok_pct", "low_confidence_events", "numeric_readings",
            "distinct_parameters", "distinct_tools", "null_timestamp_events", "time_start", "time_end",
            "failed_events", "drift_alerts"]
    out = runs[cols].copy()
    for c in ("uploaded_at", "time_start", "time_end"):
        out[c] = out[c].dt.strftime("%Y-%m-%d %H:%M:%S").where(out[c].notna(), None)
    for c in ("alarm_rate_pct", "warning_rate_pct", "parse_ok_pct"):
        out[c] = out[c].astype(float).round(4)
    return out.reset_index(drop=True)


def events_flat(runs: pd.DataFrame, ev: pd.DataFrame) -> pd.DataFrame:
    """The 'one big table': one row per event with its run's attributes copied on.

    Only run ATTRIBUTES are repeated (file, format, golden flag), never run-level totals, so nothing is
    double counted. Rates are computed in the BI tool from the 0/1 flags: sum(is_alarm) / sum(events)."""
    cols = ["event_id", "run_id", "filename", "source_format", "source_vendor", "run_status", "run_is_golden",
            "run_uploaded_at", "event_time", "fab_id", "tool_id", "tool_type", "chamber_id", "lot_id", "wafer_id",
            "recipe_name", "event_type", "severity", "alarm_code", "parameter", "unit", "value_text", "numeric_value",
            "events", "is_alarm", "is_warning", "is_numeric_reading", "parse_status"]
    meta = runs[["run_id", "filename", "source_format", "source_vendor", "status", "is_golden", "uploaded_at"]].rename(
        columns={"status": "run_status", "is_golden": "run_is_golden", "uploaded_at": "run_uploaded_at"})
    out = ev.merge(meta, on="run_id", how="left", validate="many_to_one")
    out["event_id"] = out["id"].astype("int64").astype(str)
    out["event_time"] = out["ts"].dt.strftime("%Y-%m-%d %H:%M:%S").where(out["ts"].notna(), None)
    out["run_uploaded_at"] = out["run_uploaded_at"].dt.strftime("%Y-%m-%d %H:%M:%S").where(out["run_uploaded_at"].notna(), None)
    out["run_is_golden"] = out["run_is_golden"].astype(bool).astype("int64")
    out["value_text"] = out["value"].astype("string").str.strip().replace("", pd.NA).astype(object)
    out["events"] = 1
    for c in ("is_alarm", "is_warning"):
        out[c] = out[c].astype("int64")
    out["is_numeric_reading"] = out["numeric_value"].notna().astype("int64")
    return out[cols].sort_values(["run_id", "event_time", "event_id"], kind="stable", na_position="last").reset_index(drop=True)


def tool_summary(runs: pd.DataFrame, ev: pd.DataFrame) -> pd.DataFrame:
    cols = ["fab_id", "tool_id", "tool_type", "runs", "events", "alarm_events", "warning_events", "alarm_rate_pct",
            "warning_rate_pct", "median_events_per_run", "distinct_chambers", "distinct_parameters", "numeric_readings",
            "parse_ok_pct"]
    if ev.empty:
        return pd.DataFrame(columns=cols)
    rows = []
    for (fab, tool, ttype), g in ev.groupby(["fab_id", "tool_id", "tool_type"], sort=False):
        per_run = g.groupby("run_id").size()
        rows.append({
            "fab_id": fab, "tool_id": tool, "tool_type": ttype, "runs": int(per_run.size), "events": int(len(g)),
            "alarm_events": int(g["is_alarm"].sum()), "warning_events": int(g["is_warning"].sum()),
            "alarm_rate_pct": _pct(g["is_alarm"].sum(), len(g)), "warning_rate_pct": _pct(g["is_warning"].sum(), len(g)),
            "median_events_per_run": float(per_run.median()),
            "distinct_chambers": int(g.loc[g["chamber_id"] != UNASSIGNED, "chamber_id"].nunique()),
            "distinct_parameters": int(g["parameter"].nunique()), "numeric_readings": int(g["numeric_value"].count()),
            "parse_ok_pct": _pct((g["parse_status"] == "ok").sum(), len(g)),
        })
    return pd.DataFrame(rows, columns=cols).sort_values(["events", "tool_id"], ascending=[False, True], kind="stable").reset_index(drop=True)


_SEV_RANK = {"warning": 1, "alarm": 2, "critical": 3}


def alarm_summary(ev: pd.DataFrame) -> pd.DataFrame:
    """One row per alarm_code over warning/alarm/critical events (so it sums to the run-level alarm + warning counts)."""
    cols = ["alarm_code", "worst_severity", "events", "alarm_events", "warning_events", "share_of_flagged_events_pct",
            "runs", "tools", "tool_types", "first_seen", "last_seen"]
    flagged = ev[ev["severity"].isin(["warning", "alarm", "critical"])]
    if flagged.empty:
        return pd.DataFrame(columns=cols)
    f = flagged.assign(alarm_code=flagged["alarm_code"].fillna(NO_CODE))
    rows = []
    for code, g in f.groupby("alarm_code"):
        ts = g["ts"].dropna()
        rows.append({
            "alarm_code": code, "worst_severity": max(g["severity"], key=lambda s: _SEV_RANK[s]),
            "events": int(len(g)), "alarm_events": int(g["is_alarm"].sum()), "warning_events": int(g["is_warning"].sum()),
            "share_of_flagged_events_pct": _pct(len(g), len(f)), "runs": int(g["run_id"].nunique()),
            "tools": int(g.loc[g["tool_id"] != UNASSIGNED, "tool_id"].nunique()),
            "tool_types": "|".join(sorted(set(g["tool_type"]) - {UNASSIGNED})) or UNASSIGNED,
            "first_seen": ts.min().strftime("%Y-%m-%d %H:%M:%S") if len(ts) else None,
            "last_seen": ts.max().strftime("%Y-%m-%d %H:%M:%S") if len(ts) else None,
        })
    return pd.DataFrame(rows, columns=cols).sort_values(["events", "alarm_code"], ascending=[False, True], kind="stable").reset_index(drop=True)


def parameter_summary(ev: pd.DataFrame) -> pd.DataFrame:
    """Per tool_type x parameter, across all numeric readings. Medians and percentiles, not averages."""
    cols = ["tool_type", "parameter", "unit", "readings", "runs", "median_value", "p05_value", "p95_value",
            "iqr_value", "min_value", "max_value"]
    r = ev[ev["numeric_value"].notna()]
    if r.empty:
        return pd.DataFrame(columns=cols)
    rows = []
    for (tt, p), g in r.groupby(["tool_type", "parameter"]):
        v = g["numeric_value"]
        units = g["unit"].dropna()
        rows.append({
            "tool_type": tt, "parameter": p, "unit": units.value_counts().index[0] if len(units) else None,
            "readings": int(len(v)), "runs": int(g["run_id"].nunique()), "median_value": float(v.median()),
            "p05_value": float(v.quantile(0.05)), "p95_value": float(v.quantile(0.95)),
            "iqr_value": float(v.quantile(0.75) - v.quantile(0.25)), "min_value": float(v.min()), "max_value": float(v.max()),
        })
    return pd.DataFrame(rows, columns=cols).sort_values(["readings", "parameter"], ascending=[False, True], kind="stable").reset_index(drop=True)


def run_parameter_benchmarks(runs: pd.DataFrame, ev: pd.DataFrame) -> pd.DataFrame:
    """Long format: one row per run x tool_type x parameter, compared with the other runs of the same tool type.

    `peer_median` is the median of the per-run medians over every run (this one included) that has the
    parameter on the same tool type; `peer_runs` says how many that is. With peer_runs == 1 the comparison is
    trivial and the deltas are 0, which consumers should filter on."""
    cols = ["run_id", "filename", "source_format", "is_golden", "tool_type", "parameter", "unit", "readings",
            "run_median", "run_min", "run_max", "peer_runs", "peer_median", "delta_vs_peer_median_pct", "peer_percentile",
            "golden_median", "delta_vs_golden_median_pct"]
    r = ev[ev["numeric_value"].notna()]
    if r.empty:
        return pd.DataFrame(columns=cols)
    g = r.groupby(["run_id", "tool_type", "parameter"])["numeric_value"]
    out = pd.DataFrame({"readings": g.size(), "run_median": g.median(), "run_min": g.min(), "run_max": g.max()}).reset_index()
    units = (r.dropna(subset=["unit"]).groupby(["run_id", "tool_type", "parameter"])["unit"]
             .agg(lambda s: s.value_counts().index[0]).rename("unit").reset_index())
    out = out.merge(units, on=["run_id", "tool_type", "parameter"], how="left")
    peer = out.groupby(["tool_type", "parameter"])["run_median"]
    out["peer_runs"] = peer.transform("size").astype("int64")
    out["peer_median"] = peer.transform("median")
    out["peer_percentile"] = (peer.rank(method="min") - 1) / out["peer_runs"] * 100
    out["delta_vs_peer_median_pct"] = np.where(out["peer_median"] != 0, (out["run_median"] - out["peer_median"]) / out["peer_median"].abs() * 100, np.nan)
    gold_ids = set(runs.loc[runs["is_golden"], "run_id"])
    gold = out[out["run_id"].isin(gold_ids)].groupby(["tool_type", "parameter"])["run_median"].median().rename("golden_median").reset_index()
    out = out.merge(gold, on=["tool_type", "parameter"], how="left")
    out["delta_vs_golden_median_pct"] = np.where(out["golden_median"].fillna(0) != 0,
                                                 (out["run_median"] - out["golden_median"]) / out["golden_median"].abs() * 100, np.nan)
    meta = runs[["run_id", "filename", "source_format", "is_golden"]]
    out = out.merge(meta, on="run_id", how="left")
    return out[cols].sort_values(["tool_type", "parameter", "run_id"]).reset_index(drop=True)


# --------------------------------------------------------------------------- #
# Dashboard payload (one response so every KPI on a page is consistent)
# --------------------------------------------------------------------------- #

def compute_kpis(runs: pd.DataFrame, ev: pd.DataFrame, drift: pd.DataFrame) -> list[dict]:
    n_runs, n_ev = len(runs), len(ev)
    alarms, warns = int(ev["is_alarm"].sum()), int(ev["is_warning"].sum())

    def med(s: pd.Series) -> Optional[float]:
        return float(s.median()) if len(s) else None

    return jsonable([
        {"key": "runs", "label": "Runs", "value": n_runs, "unit": "", "note": "Uploaded or streamed log files"},
        {"key": "events", "label": "Events", "value": n_ev, "unit": "", "note": "Normalised rows in scope"},
        {"key": "median_events_per_run", "label": "Median events per run", "value": med(runs["events"]), "unit": "",
         "note": "Median, because run sizes are skewed"},
        {"key": "alarm_events", "label": "Alarm events", "value": alarms, "unit": "", "note": "severity alarm or critical"},
        {"key": "alarm_rate_pct", "label": "Alarm rate", "value": _pct(alarms, n_ev), "unit": "%", "note": "alarm events / all events"},
        {"key": "median_run_alarm_rate_pct", "label": "Median run alarm rate", "value": med(runs["alarm_rate_pct"]), "unit": "%",
         "note": "Median across runs; one noisy run cannot dominate"},
        {"key": "runs_with_alarm_pct", "label": "Runs with an alarm", "value": _pct((runs["alarm_events"] > 0).sum(), n_runs), "unit": "%", "note": ""},
        {"key": "warning_events", "label": "Warning events", "value": warns, "unit": "", "note": ""},
        {"key": "parse_ok_pct", "label": "Parse OK", "value": _pct((ev["parse_status"] == "ok").sum(), n_ev), "unit": "%",
         "note": "Events with parse_status 'ok'"},
        {"key": "tools", "label": "Tools", "value": int(ev.loc[ev["tool_id"] != UNASSIGNED, "tool_id"].nunique()), "unit": "",
         "note": "Distinct assigned tool ids"},
        {"key": "parameters", "label": "Parameters", "value": int(ev["parameter"].nunique()), "unit": "", "note": ""},
        {"key": "drift_alerts", "label": "Golden-run drift alerts", "value": int(len(drift)), "unit": "", "note": ""},
    ])


def _records(df: pd.DataFrame, limit: Optional[int] = None) -> list[dict]:
    return jsonable((df.head(limit) if limit else df).to_dict("records"))


def dashboard(model: AnalyticsModel, f: Optional[Filters] = None) -> dict:
    runs, ev, drift = scope(model, f)
    tools = tool_summary(runs, ev)
    alarms = alarm_summary(ev)
    by_type = []
    for tt, g in ev.groupby("tool_type"):
        by_type.append({"tool_type": tt, "runs": int(g["run_id"].nunique()), "events": int(len(g)),
                        "alarm_events": int(g["is_alarm"].sum()), "warning_events": int(g["is_warning"].sum()),
                        "alarm_rate_pct": _pct(g["is_alarm"].sum(), len(g))})
    by_fmt = [{"source_format": k, "runs": int(len(g)), "events": int(g["events"].sum()),
               "median_events_per_run": float(g["events"].median())} for k, g in runs.groupby("source_format")]
    sev = ev["severity"].value_counts()
    return jsonable({
        "scope": {"runs": len(runs), "events": len(ev), "filters": f.to_dict() if f else {}},
        "kpis": compute_kpis(runs, ev, drift),
        "severity_distribution": [{"severity": s, "events": int(sev.get(s, 0))} for s in VALID_SEVERITIES],
        "by_tool_type": sorted(by_type, key=lambda r: (-r["events"], r["tool_type"])),
        "by_source_format": sorted(by_fmt, key=lambda r: (-r["runs"], r["source_format"])),
        "tools": _records(tools, 50),
        "top_alarm_codes": _records(alarms, 15),
        "parameters": _records(parameter_summary(ev), 50),
        "runs": _records(runs_table(runs).sort_values(["alarm_rate_pct", "events"], ascending=False, kind="stable"), 200),
        "drift": _records(drift.sort_values("pct_deviation", key=lambda s: s.abs(), ascending=False), 50),
    })


# --------------------------------------------------------------------------- #
# Run benchmark (one run vs its peers)
# --------------------------------------------------------------------------- #

def benchmark_run(model: AnalyticsModel, run_id: str) -> dict:
    hit = model.runs[model.runs["run_id"] == run_id]
    if hit.empty:
        raise KeyError(run_id)
    row = hit.iloc[0]
    bench = run_parameter_benchmarks(model.runs, model.events)
    mine = bench[bench["run_id"] == run_id]
    peers = model.runs[model.runs["tool_type"] == row["tool_type"]]
    metrics = []
    for key, label, unit in (("events", "Events", ""), ("alarm_rate_pct", "Alarm rate", "%"),
                             ("warning_rate_pct", "Warning rate", "%"), ("parse_ok_pct", "Parse OK", "%")):
        v = float(row[key])
        med = float(peers[key].median())
        metrics.append({"metric": key, "label": label, "unit": unit, "value": v, "peer_median": med,
                        "delta_vs_peer_median_pct": (v - med) / abs(med) * 100 if med else None,
                        "peer_percentile": float((peers[key] < v).sum() / len(peers) * 100)})
    return jsonable({
        "run": runs_table(hit).iloc[0].to_dict(), "peer_basis": "tool_type", "peer_tool_type": row["tool_type"],
        "peer_runs": int(len(peers)), "run_metrics": metrics, "parameters": mine.to_dict("records"),
    })


def search_runs(model: AnalyticsModel, q: str, limit: int = 20) -> list[dict]:
    q = (q or "").strip().lower()
    r = model.runs
    if q:
        r = r[r["run_id"].str.lower().str.contains(re.escape(q)) | r["filename"].astype(str).str.lower().str.contains(re.escape(q))]
    r = r.head(max(1, min(int(limit), 100)))
    return jsonable([{"run_id": x.run_id, "filename": x.filename, "source_format": x.source_format,
                      "tool_type": x.tool_type, "events": int(x.events)} for x in r.itertuples()])


# --------------------------------------------------------------------------- #
# Data-quality report
# --------------------------------------------------------------------------- #

def data_quality_report(model: AnalyticsModel) -> dict:
    q = model.quality
    recon = reconcile(model)
    return jsonable({
        "summary": {
            "runs": q["runs_rows"], "events": q["events_rows"],
            "rules_passed": sum(r["status"] == "pass" for r in q["rules"]),
            "rules_warned": sum(r["status"] == "warn" for r in q["rules"]),
            "rules_failed": sum(r["status"] == "fail" for r in q["rules"]),
            "reconciliation_passed": all(c["passed"] for c in recon),
        },
        "rules": q["rules"], "reconciliation": recon, "parse_status_counts": q["parse_status_counts"],
        "placeholder_events": q["placeholder_events"], "source": model.source,
    })


# --------------------------------------------------------------------------- #
# Loading from the application database
# --------------------------------------------------------------------------- #

_CACHE: dict[tuple, AnalyticsModel] = {}


def _fingerprint(conn) -> tuple:
    from sqlalchemy import text
    q = lambda sql: tuple(conn.execute(text(sql)).one())
    return (q("SELECT COUNT(*), COALESCE(MAX(id),0), COALESCE(SUM(total_events),0), COALESCE(SUM(alarm_count),0) FROM runs"),
            q("SELECT COUNT(*), COALESCE(MAX(id),0) FROM events"), q("SELECT COUNT(*), COALESCE(MAX(id),0) FROM drift_alerts"),
            q("SELECT COUNT(*) FROM failed_events"))


def load_model(engine=None, *, force: bool = False) -> AnalyticsModel:
    """Read the app database (whatever DATABASE_URL points at) and build the validated model.

    Cached on a cheap fingerprint (row counts, max ids, summed counters), so a new upload or stream
    append is picked up on the next request. In-place edits that change none of those would not be."""
    from sqlalchemy import text
    if engine is None:
        from app.database import engine as default_engine
        engine = default_engine
    try:
        with engine.connect() as conn:
            key = (str(engine.url.render_as_string(hide_password=True)), _fingerprint(conn))
            if not force and key in _CACHE:
                return _CACHE[key]
            runs = pd.read_sql(text("SELECT " + ", ".join(RUN_COLUMNS) + " FROM runs"), conn)
            events = pd.read_sql(text("SELECT " + ", ".join(EVENT_COLUMNS) + " FROM events"), conn)
            drift = pd.read_sql(text("SELECT " + ", ".join(DRIFT_COLUMNS) + " FROM drift_alerts"), conn)
            failed = pd.read_sql(text("SELECT run_id, COUNT(*) AS n FROM failed_events GROUP BY run_id"), conn)
    except DataValidationError:
        raise
    except Exception as e:  # database unreachable, table missing, ...
        raise DataValidationError(f"Could not read the application database: {type(e).__name__}: {e}") from e
    source = {"origin": "application database", "database": engine.url.get_backend_name(),
              "loaded_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "rows": {"runs": len(runs), "events": len(events), "drift_alerts": len(drift)}}
    model = build_model(runs, events, drift, dict(zip(failed["run_id"].astype(str), failed["n"])), source)
    _CACHE.clear()
    _CACHE[key] = model
    return model
