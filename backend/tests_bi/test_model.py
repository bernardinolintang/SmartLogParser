"""Step 1: the validated analytics model. Expected values are worked out by hand from tests_bi/conftest.py."""
import json

import numpy as np
import pandas as pd
import pytest

from app.bi import model as M


def kpi(model, key, f=None):
    return {k["key"]: k["value"] for k in M.dashboard(model, f)["kpis"]}[key]


# ---------------------------------------------------------------- counts and definitions
def test_counts(model):
    assert len(model.runs) == 3 and len(model.events) == 11
    assert kpi(model, "runs") == 3 and kpi(model, "events") == 11


def test_alarm_includes_critical_and_warning_is_separate(model):
    assert kpi(model, "alarm_events") == 2          # one 'alarm' + one 'critical'
    assert kpi(model, "warning_events") == 1


def test_rates_and_health_score(model):
    a = model.runs.set_index("run_id").loc["RUN_A"]
    assert a["alarm_rate_pct"] == pytest.approx(25.0)     # 1 / 4
    assert a["warning_rate_pct"] == pytest.approx(25.0)
    assert a["health_score"] == 0.75                      # 1 - 1/4
    assert kpi(model, "alarm_rate_pct") == pytest.approx(2 / 11 * 100)


def test_medians_not_means(model):
    # events per run are 4, 5, 2: median 4, mean 3.67
    assert kpi(model, "median_events_per_run") == 4
    # run alarm rates are 25, 20, 0: median 20
    assert kpi(model, "median_run_alarm_rate_pct") == pytest.approx(20.0)


def test_parameter_summary_uses_median(model):
    ps = M.parameter_summary(model.events).set_index(["tool_type", "parameter"])
    row = ps.loc[("etch", "rf_power")]
    assert row["readings"] == 5 and row["runs"] == 2
    assert row["median_value"] == 110                      # 100,102,110,120,130  (mean would be 112.4)
    assert row["min_value"] == 100 and row["max_value"] == 130 and row["unit"] == "W"


def test_non_numeric_reading_is_excluded_but_reported(model):
    ps = M.parameter_summary(model.events).set_index(["tool_type", "parameter"])
    assert ps.loc[("deposition", "pressure"), "readings"] == 1          # 'abc' dropped
    assert model.quality["readings_non_numeric"] == 1
    assert model.events["numeric_value"].isna().sum() == 11 - 6          # 6 numeric readings in total
    assert model.events.loc[model.events["event_type"] == "ALARM", "numeric_value"].isna().all()


def test_placeholder_becomes_unassigned_and_is_counted(model):
    assert set(model.events.loc[model.events["run_id"] == "RUN_C", "tool_id"]) == {M.UNASSIGNED}
    assert model.quality["placeholder_events"]["tool_id"] == 2
    assert kpi(model, "tools") == 2                          # unassigned is not a tool


def test_run_level_metrics(model):
    c = model.runs.set_index("run_id").loc["RUN_C"]
    assert c["events"] == 2 and c["failed_events"] == 3 and c["numeric_readings"] == 1
    assert c["tool_type"] == "deposition" and c["distinct_tools"] == 0
    b = model.runs.set_index("run_id").loc["RUN_B"]
    assert b["drift_alerts"] == 1 and b["distinct_parameters"] == 2     # rf_power + alm_201


def test_timestamps_mixed_formats(model):
    c = model.runs.set_index("run_id").loc["RUN_C"]
    assert c["time_start"] == pd.Timestamp("2026-01-01 09:00:00")
    assert model.quality["timestamp_without_year"] == 1       # "Jan  1 09:01:00" has no year
    assert c["null_timestamp_events"] == 1


# ---------------------------------------------------------------- hard validation
def _mutate(frames, which, fn):
    r, e, d = (x.copy() for x in frames)
    {"runs": lambda: fn(r), "events": lambda: fn(e), "drift": lambda: fn(d)}[which]()
    return r, e, d


@pytest.mark.parametrize("which,mutation,message", [
    ("runs", lambda r: r.__setitem__("run_id", ["RUN_A", "RUN_A", "RUN_C"]), "not unique"),
    ("runs", lambda r: r.__setitem__("run_id", [None, "RUN_B", "RUN_C"]), "missing values"),
    ("runs", lambda r: r.__setitem__("alarm_count", [-1, 1, 0]), "negative"),
    ("runs", lambda r: r.drop(columns=["status"], inplace=True), "missing required columns"),
    ("events", lambda e: e.__setitem__("run_id", ["RUN_X"] + ["RUN_A"] * 10), "not in runs"),
    ("events", lambda e: e.__setitem__("severity", ["fatal"] + ["info"] * 10), "unknown values"),
    ("events", lambda e: e.__setitem__("id", [1] * 11), "not unique"),
    ("events", lambda e: e.drop(columns=["severity"], inplace=True), "missing required columns"),
    ("drift", lambda d: d.__setitem__("run_id", ["RUN_NOPE"]), "not in runs"),
])
def test_hard_validation_failures(frames, which, mutation, message):
    r, e, d = _mutate(frames, which, mutation)
    with pytest.raises(M.DataValidationError, match=message):
        M.build_model(r, e, d)


def test_blank_severity_is_counted_as_info_not_an_error(frames):
    r, e, d = _mutate(frames, "events", lambda e: e.__setitem__("severity", [None] + ["info"] * 10))
    # RUN_A's stored alarm/warning no longer match, so reconciliation (not the load) reports it
    m = M.build_model(r, e, d)
    assert m.quality["null_severity_defaulted_to_info"] == 1


def test_stored_counter_mismatch_is_reported_not_hidden(frames):
    r, e, d = _mutate(frames, "runs", lambda r: r.__setitem__("alarm_count", [1, 9, 0]))
    m = M.build_model(r, e, d)                                # still builds: the events table is the truth
    bad = [c for c in M.reconcile(m) if not c["passed"]]
    assert len(bad) == 1 and "alarm_count" in bad[0]["check"] and "RUN_B" in bad[0]["note"]
    assert M.data_quality_report(m)["summary"]["reconciliation_passed"] is False
    assert m.runs.set_index("run_id").loc["RUN_B", "alarm_events"] == 1       # actual count, not the stored 9


def test_clean_data_reconciles(model):
    assert all(c["passed"] for c in M.reconcile(model))
    assert M.data_quality_report(model)["summary"]["reconciliation_passed"] is True


def test_empty_database_builds_an_empty_model():
    cols = lambda c: pd.DataFrame(columns=c)
    m = M.build_model(cols(M.RUN_COLUMNS), cols(M.EVENT_COLUMNS), cols(M.DRIFT_COLUMNS))
    assert m.is_empty
    d = M.dashboard(m)
    assert d["scope"]["runs"] == 0 and d["runs"] == [] and kpi(m, "alarm_rate_pct") == 0


# ---------------------------------------------------------------- filters
def test_filters(model):
    assert kpi(model, "runs", M.Filters(source_format=("csv",))) == 2
    assert kpi(model, "events", M.Filters(source_format=("csv",))) == 9
    assert kpi(model, "runs", M.Filters(tool_type=("deposition",))) == 1
    assert kpi(model, "runs", M.Filters(golden=("golden",))) == 1
    assert kpi(model, "runs", M.Filters(golden=("not_golden",))) == 2
    assert kpi(model, "runs", M.Filters(source_format=("csv",), golden=("not_golden",))) == 1
    assert kpi(model, "runs", M.Filters(status=("failed",))) == 0


def test_filtered_numbers_are_consistent_with_unfiltered(model):
    parts = sum(kpi(model, "events", M.Filters(source_format=(f,))) for f in ("csv", "json"))
    assert parts == kpi(model, "events")


@pytest.mark.parametrize("bad", [{"nope": ["x"]}, {"golden": ["maybe"]}, {"status": 5}, {"status": ["x"] * 51}])
def test_bad_filters_rejected(bad):
    with pytest.raises(ValueError):
        M.Filters.from_mapping(bad)


# ---------------------------------------------------------------- derived tables
def test_alarm_summary_sums_to_run_level_counts(model):
    a = M.alarm_summary(model.events)
    assert a["events"].sum() == kpi(model, "alarm_events") + kpi(model, "warning_events") == 3
    top = a.set_index("alarm_code").loc["ALM_201"]
    assert top["events"] == 2 and top["runs"] == 2 and top["worst_severity"] == "critical"
    assert a["share_of_flagged_events_pct"].sum() == pytest.approx(100.0)


def test_tool_summary_totals_match_events(model):
    t = M.tool_summary(model.runs, model.events)
    assert t["events"].sum() == len(model.events)
    assert t["alarm_events"].sum() == kpi(model, "alarm_events")
    e1 = t.set_index("tool_id").loc["ETCH01"]
    assert e1["alarm_rate_pct"] == pytest.approx(25.0)


def test_benchmarks_peer_and_golden(model):
    b = M.run_parameter_benchmarks(model.runs, model.events).set_index(["run_id", "tool_type", "parameter"])
    a, bb = b.loc[("RUN_A", "etch", "rf_power")], b.loc[("RUN_B", "etch", "rf_power")]
    assert a["run_median"] == 101 and bb["run_median"] == 120          # medians of 100,102 and 110,130,120
    assert a["peer_runs"] == 2 and a["peer_median"] == 110.5           # median of 101 and 120
    assert bb["delta_vs_peer_median_pct"] == pytest.approx((120 - 110.5) / 110.5 * 100)
    assert bb["golden_median"] == 101 and bb["delta_vs_golden_median_pct"] == pytest.approx((120 - 101) / 101 * 100)
    solo = b.loc[("RUN_C", "deposition", "pressure")]
    assert solo["peer_runs"] == 1 and solo["delta_vs_peer_median_pct"] == 0 and pd.isna(solo["golden_median"])


def test_benchmark_run_and_search(model):
    out = M.benchmark_run(model, "RUN_B")
    assert out["peer_runs"] == 2 and out["peer_tool_type"] == "etch"
    ev = {m["metric"]: m for m in out["run_metrics"]}["events"]
    assert ev["value"] == 5 and ev["peer_median"] == 4.5
    with pytest.raises(KeyError):
        M.benchmark_run(model, "RUN_NOPE")
    assert [r["run_id"] for r in M.search_runs(model, "run_b")] == ["RUN_B"]


def test_runs_table_has_no_stored_counters_and_formats_times(model):
    t = M.runs_table(model.runs)
    assert not [c for c in t.columns if c.startswith("stored_")]
    assert t["events"].sum() == 11
    assert t.set_index("run_id").loc["RUN_A", "time_start"] == "2026-01-03 09:00:00"


def test_dashboard_is_json_serialisable_and_nan_free(model):
    d = M.dashboard(model)
    text = json.dumps(d, allow_nan=False)              # raises on NaN / inf
    assert "NaN" not in text
    json.dumps(M.data_quality_report(model), allow_nan=False)
    json.dumps(model.meta(), allow_nan=False)


def test_jsonable_handles_numpy_and_nan():
    assert M.jsonable({"a": np.int64(3), "b": float("nan"), "c": np.float64("inf"), "d": pd.NaT, "e": [np.bool_(True)]}) == \
        {"a": 3, "b": None, "c": None, "d": None, "e": [True]}


# ---------------------------------------------------------------- loading from a real (SQLite) application database
def test_load_model_from_database(tmp_engine):
    m = M.load_model(tmp_engine, force=True)
    assert len(m.runs) == 3 and len(m.events) == 11
    assert m.runs.set_index("run_id").loc["RUN_C", "failed_events"] == 3
    assert m.source["origin"] == "application database" and m.source["database"] == "sqlite"
    assert all(c["passed"] for c in M.reconcile(m))


def test_load_model_cache_notices_new_events(tmp_engine):
    from sqlalchemy import text
    m1 = M.load_model(tmp_engine, force=True)
    assert M.load_model(tmp_engine) is m1                                  # cached while nothing changes
    with tmp_engine.begin() as c:
        c.execute(text("INSERT INTO events (run_id, severity, event_type, parse_status) VALUES ('RUN_A','info','INFO','ok')"))
        c.execute(text("UPDATE runs SET total_events = 5 WHERE run_id = 'RUN_A'"))
    m2 = M.load_model(tmp_engine)
    assert m2 is not m1 and len(m2.events) == 12


def test_load_model_reports_unreadable_database(tmp_path):
    from sqlalchemy import create_engine
    eng = create_engine(f"sqlite:///{(tmp_path / 'empty.db').as_posix()}")   # no tables at all
    with pytest.raises(M.DataValidationError, match="Could not read the application database"):
        M.load_model(eng, force=True)


def test_matches_the_existing_bi_kpis_endpoint(tmp_engine):
    """Reconcile against the application's own /api/bi/kpis numbers (same health_score formula)."""
    from sqlalchemy.orm import sessionmaker
    from app.routes.bi import bi_kpis
    m = M.load_model(tmp_engine, force=True)
    with sessionmaker(bind=tmp_engine)() as db:
        theirs = {r["run_id"]: r for r in bi_kpis(run_id=None, limit=200, offset=0, db=db)}
    for r in m.runs.itertuples():
        assert theirs[r.run_id]["total_events"] == r.events
        assert theirs[r.run_id]["alarm_count"] == r.alarm_events
        assert theirs[r.run_id]["warning_count"] == r.warning_events
        assert theirs[r.run_id]["health_score"] == r.health_score
