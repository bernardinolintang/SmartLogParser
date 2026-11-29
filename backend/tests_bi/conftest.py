import sys
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # make `app` importable (run pytest from backend/)

# Hand-built dataset with known answers (see test_model.py for the arithmetic).
#   RUN_A etch  csv  golden : 4 events  (2 readings rf_power 100,102 | 1 alarm ALM_201 | 1 warning ALM_301)
#   RUN_B etch  csv         : 5 events  (3 readings rf_power 110,130,120 | 1 critical ALM_201 | 1 STEP_START)
#   RUN_C depo  json        : 2 events  (pressure 5.0 and pressure 'abc'; tool_id '_DEFAULT')
RUNS = [
    dict(run_id="RUN_A", filename="a.csv", source_format="csv", source_vendor="vendorX", uploaded_at="2026-01-03 10:00:00",
         status="completed", is_golden=True, total_events=4, alarm_count=1, warning_count=1, needs_review=False),
    dict(run_id="RUN_B", filename="b.csv", source_format="csv", source_vendor="vendorX", uploaded_at="2026-01-02 10:00:00",
         status="completed", is_golden=False, total_events=5, alarm_count=1, warning_count=0, needs_review=False),
    dict(run_id="RUN_C", filename="c.json", source_format="json", source_vendor="unknown", uploaded_at="2026-01-01 10:00:00",
         status="completed", is_golden=False, total_events=2, alarm_count=0, warning_count=0, needs_review=True),
]


def _ev(i, run, ts, tool, ttype, etype, param, value, sev, code=None, parse="ok", chamber="CH1"):
    return dict(id=i, run_id=run, timestamp=ts, fab_id="FAB1", tool_id=tool, tool_type=ttype, chamber_id=chamber,
                lot_id=None, wafer_id=None, recipe_name="R1", event_type=etype, parameter=param, value=value,
                unit="W" if param == "rf_power" else None, alarm_code=code, severity=sev, parse_status=parse)


EVENTS = [
    _ev(1, "RUN_A", "2026-01-03 09:00:00", "ETCH01", "etch", "PARAMETER_READING", "rf_power", "100", "info"),
    _ev(2, "RUN_A", "2026-01-03 09:01:00", "ETCH01", "etch", "PARAMETER_READING", "rf_power", "102", "info"),
    _ev(3, "RUN_A", "2026-01-03 09:02:00", "ETCH01", "etch", "ALARM", "alm_201", None, "alarm", "ALM_201", parse="low_confidence"),
    _ev(4, "RUN_A", "2026-01-03 09:03:00", "ETCH01", "etch", "WARNING", "alm_301", None, "warning", "ALM_301"),
    _ev(5, "RUN_B", "2026-01-02 09:00:00", "ETCH02", "etch", "PARAMETER_READING", "rf_power", "110", "info"),
    _ev(6, "RUN_B", "2026-01-02 09:01:00", "ETCH02", "etch", "PARAMETER_READING", "rf_power", "130", "info"),
    _ev(7, "RUN_B", "2026-01-02 09:02:00", "ETCH02", "etch", "PARAMETER_READING", "rf_power", "120", "info"),
    _ev(8, "RUN_B", "2026-01-02 09:03:00", "ETCH02", "etch", "ALARM", "alm_201", None, "critical", "ALM_201"),
    _ev(9, "RUN_B", "2026-01-02 09:04:00", "ETCH02", "etch", "STEP_START", None, None, "info"),
    _ev(10, "RUN_C", "2026-01-01 09:00:00", "_DEFAULT", "deposition", "PARAMETER_READING", "pressure", "5.0", "info", chamber="_DEFAULT"),
    _ev(11, "RUN_C", "Jan  1 09:01:00", "_DEFAULT", "deposition", "PARAMETER_READING", "pressure", "abc", "info", parse="partial", chamber="_DEFAULT"),
]

DRIFT = [dict(run_id="RUN_B", tool_id="ETCH02", parameter="rf_power", baseline_value=101.0, current_value=120.0,
              pct_deviation=18.8, severity="warning")]


@pytest.fixture
def frames():
    return pd.DataFrame(RUNS), pd.DataFrame(EVENTS), pd.DataFrame(DRIFT)


@pytest.fixture
def model(frames):
    from app.bi import model as M
    r, e, d = frames
    return M.build_model(r, e, d, {"RUN_C": 3})


@pytest.fixture
def tmp_engine(tmp_path, frames):
    """A real SQLite database with the application's own schema, filled with the hand-built data."""
    from sqlalchemy import create_engine, text
    from app import models  # noqa: F401  (registers tables)
    from app.database import Base
    eng = create_engine(f"sqlite:///{(tmp_path / 'bi_test.db').as_posix()}")
    Base.metadata.create_all(eng)
    r, e, d = frames
    with eng.begin() as c:
        for row in r.to_dict("records"):
            row = dict(row, uploaded_at=pd.Timestamp(row["uploaded_at"]).to_pydatetime())
            c.execute(text("INSERT INTO runs (run_id, filename, source_format, source_vendor, uploaded_at, status, is_golden,"
                           " total_events, alarm_count, warning_count, needs_review) VALUES (:run_id, :filename, :source_format,"
                           " :source_vendor, :uploaded_at, :status, :is_golden, :total_events, :alarm_count, :warning_count, :needs_review)"), row)
        for row in e.astype(object).where(e.notna(), None).to_dict("records"):
            c.execute(text("INSERT INTO events (id, run_id, timestamp, fab_id, tool_id, tool_type, chamber_id, lot_id, wafer_id,"
                           " recipe_name, event_type, parameter, value, unit, alarm_code, severity, parse_status) VALUES (:id, :run_id,"
                           " :timestamp, :fab_id, :tool_id, :tool_type, :chamber_id, :lot_id, :wafer_id, :recipe_name, :event_type,"
                           " :parameter, :value, :unit, :alarm_code, :severity, :parse_status)"), row)
        for row in d.to_dict("records"):
            c.execute(text("INSERT INTO drift_alerts (run_id, tool_id, parameter, baseline_value, current_value, pct_deviation,"
                           " severity) VALUES (:run_id, :tool_id, :parameter, :baseline_value, :current_value, :pct_deviation, :severity)"), row)
        c.execute(text("INSERT INTO failed_events (run_id, raw_line, error) VALUES ('RUN_C','x','e'), ('RUN_C','y','e'), ('RUN_C','z','e')"))
    yield eng
    eng.dispose()
