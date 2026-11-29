"""Step 3: CSV / manifest export, validation gate and the S3 sync (botocore Stubber checks request shapes)."""
import hashlib
import importlib.util
import json
from pathlib import Path

import boto3
import pandas as pd
import pytest
from botocore.stub import ANY, Stubber

from app.bi import exports as X
from app.bi import model as M

ALL_ON = {"BlockPublicAcls": True, "IgnorePublicAcls": True, "BlockPublicPolicy": True, "RestrictPublicBuckets": True}
N_OBJECTS = len(X.TABLES) * 2 + 1          # csvs + manifests + metadata


@pytest.fixture
def exported(tmp_path, model):
    res = X.write_exports(model, tmp_path / "out", bucket="my-bucket", prefix="slp/")
    return res.out_dir, res


def s3_client():
    # Dummy values only: the Stubber answers every call, nothing is sent to AWS.
    return boto3.client("s3", region_name="ap-southeast-1", aws_access_key_id="testing", aws_secret_access_key="testing")


# ---------------------------------------------------------------- files
def test_writes_every_csv_manifest_and_metadata(exported):
    out, res = exported
    for t in X.TABLES:
        assert (out / f"{t}.csv").exists() and (out / "manifests" / f"{t}.manifest.json").exists()
    assert (out / "export_metadata.json").exists()
    assert {f["table"] for f in res.files} == set(X.TABLES)


def test_row_counts_and_checksums_match_files(exported):
    out, res = exported
    meta = json.loads((out / "export_metadata.json").read_text(encoding="utf-8"))
    for f in meta["files"]:
        p = out / f["file"]
        assert hashlib.sha256(p.read_bytes()).hexdigest() == f["sha256"]
        assert len(pd.read_csv(p)) == f["rows"]
    assert len(meta["files"]) == len(X.TABLES) == 5 and meta["total_runs"] == 3 and meta["total_events"] == 11
    assert all(c["passed"] for c in meta["validation"])


def test_csv_values_agree_with_the_model(exported, model):
    out, _ = exported
    runs = pd.read_csv(out / "runs.csv", dtype={"run_id": str})
    assert runs["events"].sum() == 11 and runs["alarm_events"].sum() == 2
    assert runs.set_index("run_id").loc["RUN_A", "health_score"] == 0.75
    assert set(runs["is_golden"]) <= {0, 1} and runs["is_golden"].sum() == 1
    alarms = pd.read_csv(out / "alarm_summary.csv", dtype=str)
    assert alarms.set_index("alarm_code").loc["ALM_201", "events"] == "2"


def test_identifier_columns_stay_text_with_leading_zeros(tmp_path, frames):
    r, e, d = (x.copy() for x in frames)
    e.loc[e["alarm_code"] == "ALM_201", "alarm_code"] = "0042"
    e.loc[e["tool_id"] == "ETCH01", "tool_id"] = "007"
    m = M.build_model(r, e, d)
    X.write_exports(m, tmp_path)
    assert "0042" in (tmp_path / "alarm_summary.csv").read_text(encoding="utf-8")
    assert "007" in (tmp_path / "tool_summary.csv").read_text(encoding="utf-8")


def test_string_columns_exist_in_the_tables(model):
    for t, df in X.build_tables(model).items():
        assert set(X.STRING_COLUMNS[t]) <= set(df.columns), t


def test_manifest_format(exported):
    out, _ = exported
    mf = json.loads((out / "manifests" / "runs.manifest.json").read_text(encoding="utf-8"))
    assert mf["fileLocations"][0]["URIs"] == ["s3://my-bucket/slp/runs.csv"]
    assert mf["globalUploadSettings"]["containsHeader"] == "true" and mf["globalUploadSettings"]["format"] == "CSV"


def test_placeholder_bucket_when_none_given(tmp_path, model):
    X.write_exports(model, tmp_path)
    assert X.PLACEHOLDER_BUCKET in (tmp_path / "manifests" / "runs.manifest.json").read_text(encoding="utf-8")


def test_schema_markdown_documents_every_column_and_strings(model):
    md = X.schema_markdown(model)
    for t, df in X.build_tables(model).items():
        assert f"## {t}.csv" in md
        for c in df.columns:
            assert f"`{c}`" in md
    assert "| `run_id` | string (ID) | **String** |" in md
    assert "| `alarm_events` | integer | Integer |" in md


# ---------------------------------------------------------------- validation gate
def test_export_blocked_and_nothing_written_when_counters_disagree(tmp_path, frames):
    r, e, d = (x.copy() for x in frames)
    r["alarm_count"] = [1, 9, 0]
    m = M.build_model(r, e, d)
    with pytest.raises(X.ExportValidationError, match="alarm_count"):
        X.write_exports(m, tmp_path / "out")
    assert not (tmp_path / "out").exists()


def test_export_blocked_when_tables_disagree(model):
    tables = X.build_tables(model)
    tables["tool_summary"].loc[0, "events"] += 1
    with pytest.raises(X.ExportValidationError, match="tool_summary events sum"):
        X.validate_tables(model, tables)


def test_export_blocked_for_empty_model(tmp_path):
    cols = lambda c: pd.DataFrame(columns=c)
    m = M.build_model(cols(M.RUN_COLUMNS), cols(M.EVENT_COLUMNS), cols(M.DRIFT_COLUMNS))
    with pytest.raises(X.ExportValidationError, match="something to export"):
        X.write_exports(m, tmp_path / "out")


# ---------------------------------------------------------------- S3 sync
def test_sync_uploads_everything_encrypted_with_valid_request_shapes(exported):
    out, _ = exported
    s3 = s3_client()
    with Stubber(s3) as st:
        st.add_response("head_bucket", {}, {"Bucket": "my-bucket"})
        st.add_response("get_public_access_block", {"PublicAccessBlockConfiguration": ALL_ON}, {"Bucket": "my-bucket"})
        for _ in range(N_OBJECTS):
            st.add_response("put_object", {}, {"Bucket": "my-bucket", "Key": ANY, "Body": ANY,
                                               "ServerSideEncryption": "AES256", "ContentType": ANY})
        uris = X.sync_to_s3(out, "my-bucket", "slp/", client_factory=lambda: s3, log=lambda *_: None)
        st.assert_no_pending_responses()
    assert len(uris) == N_OBJECTS and "s3://my-bucket/slp/runs.csv" in uris
    assert "s3://my-bucket/slp/manifests/runs.manifest.json" in uris


@pytest.mark.parametrize("off", ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"])
def test_sync_refuses_a_bucket_with_any_public_access_setting_off(exported, off):
    s3 = s3_client()
    with Stubber(s3) as st:
        st.add_response("head_bucket", {}, {"Bucket": "my-bucket"})
        st.add_response("get_public_access_block", {"PublicAccessBlockConfiguration": {**ALL_ON, off: False}}, {"Bucket": "my-bucket"})
        with pytest.raises(X.SyncError, match=off):
            X.sync_to_s3(exported[0], "my-bucket", "slp", client_factory=lambda: s3, log=lambda *_: None)
        st.assert_no_pending_responses()        # and no put_object was attempted (none was queued)


def test_sync_refuses_a_bucket_with_no_block_configuration(exported):
    s3 = s3_client()
    with Stubber(s3) as st:
        st.add_response("head_bucket", {}, {"Bucket": "my-bucket"})
        st.add_client_error("get_public_access_block", "NoSuchPublicAccessBlockConfiguration", expected_params={"Bucket": "my-bucket"})
        with pytest.raises(X.SyncError, match="no Block Public Access"):
            X.sync_to_s3(exported[0], "my-bucket", "slp", client_factory=lambda: s3, log=lambda *_: None)


def test_sync_warns_but_proceeds_when_block_status_cannot_be_read(exported):
    logs = []
    s3 = s3_client()
    with Stubber(s3) as st:
        st.add_response("head_bucket", {}, {"Bucket": "my-bucket"})
        st.add_client_error("get_public_access_block", "AccessDenied", expected_params={"Bucket": "my-bucket"})
        for _ in range(N_OBJECTS):
            st.add_response("put_object", {})
        X.sync_to_s3(exported[0], "my-bucket", "slp", client_factory=lambda: s3, log=logs.append)
    assert any("could not verify" in line for line in logs)


@pytest.mark.parametrize("bucket", ["", X.PLACEHOLDER_BUCKET])
def test_sync_requires_a_real_bucket(exported, bucket):
    with pytest.raises(X.SyncError, match="No bucket"):
        X.sync_to_s3(exported[0], bucket, "slp", client_factory=lambda: pytest.fail("must not create a client"))


def test_sync_inaccessible_bucket(exported):
    s3 = s3_client()
    with Stubber(s3) as st:
        st.add_client_error("head_bucket", "404", expected_params={"Bucket": "nope"})
        with pytest.raises(X.SyncError, match="Cannot access bucket"):
            X.sync_to_s3(exported[0], "nope", "slp", client_factory=lambda: s3, log=lambda *_: None)


def test_sync_needs_export_first(tmp_path):
    with pytest.raises(X.SyncError, match="Run the export first"):
        X.sync_to_s3(tmp_path, "b", "p", client_factory=lambda: pytest.fail("must not create a client"))


def test_the_exporter_never_references_access_keys():
    src = Path(X.__file__).read_text(encoding="utf-8")
    for needle in ("aws_access_key_id", "aws_secret_access_key", "AWS_SECRET", "create_bucket", "put_bucket"):
        assert needle not in src, needle


# ---------------------------------------------------------------- the command-line script
def _script():
    path = Path(__file__).resolve().parents[2] / "scripts" / "export_bi_data.py"
    spec = importlib.util.spec_from_file_location("export_bi_data", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_script_writes_files_and_returns_zero(tmp_path, model, monkeypatch, capsys):
    s = _script()
    monkeypatch.setattr(s.M, "load_model", lambda **kw: model)
    model.source.setdefault("database", "test")
    assert s.main(["--out", str(tmp_path), "--schema-doc", str(tmp_path / "schema.md")]) == 0
    assert (tmp_path / "runs.csv").exists() and (tmp_path / "schema.md").exists()
    assert "checks passed" in capsys.readouterr().out


def test_script_exits_2_when_validation_fails(tmp_path, frames, monkeypatch, capsys):
    s = _script()
    r, e, d = (x.copy() for x in frames)
    r["total_events"] = [9, 9, 9]
    monkeypatch.setattr(s.M, "load_model", lambda **kw: M.build_model(r, e, d, source={"database": "test"}))
    assert s.main(["--out", str(tmp_path / "o")]) == 2
    assert "EXPORT BLOCKED" in capsys.readouterr().err and not (tmp_path / "o").exists()


def test_script_never_syncs_without_the_flag(tmp_path, model, monkeypatch):
    s = _script()
    monkeypatch.setattr(s.M, "load_model", lambda **kw: model)
    monkeypatch.setattr(s.E, "sync_to_s3", lambda *a, **k: pytest.fail("sync must be opt-in"))
    model.source.setdefault("database", "test")
    assert s.main(["--out", str(tmp_path), "--bucket", "my-bucket"]) == 0


# ---------------------------------------------------------------- the one big table + workbook
def test_events_flat_is_one_row_per_event_with_run_attributes(model):
    f = M.events_flat(model.runs, model.events)
    assert len(f) == 11 and f["event_id"].is_unique and f["events"].sum() == 11
    assert f["is_alarm"].sum() == 2 and f["is_warning"].sum() == 1 and f["is_numeric_reading"].sum() == 6
    row = f[f["event_id"] == "3"].iloc[0]
    assert row["run_id"] == "RUN_A" and row["filename"] == "a.csv" and row["run_is_golden"] == 1
    assert row["alarm_code"] == "ALM_201" and row["severity"] == "alarm" and row["event_time"] == "2026-01-03 09:02:00"
    assert not [c for c in f.columns if c in ("alarm_rate_pct", "health_score", "alarm_events")]   # no run totals to double count


def test_events_flat_alarm_rate_computed_from_flags_matches_runs(model):
    f = M.events_flat(model.runs, model.events)
    by_run = f.groupby("run_id").apply(lambda g: g["is_alarm"].sum() / g["events"].sum() * 100, include_groups=False)
    for r in model.runs.itertuples():
        assert by_run[r.run_id] == pytest.approx(r.alarm_rate_pct)


def test_events_flat_keeps_leading_zero_ids_as_text(tmp_path, frames):
    r, e, d = (x.copy() for x in frames)
    e["wafer_id"] = "00042"
    X.write_exports(M.build_model(r, e, d), tmp_path)
    assert "00042" in (tmp_path / "events_flat.csv").read_text(encoding="utf-8")


def test_workbook_has_every_table_events_flat_first(tmp_path, model):
    from openpyxl import load_workbook
    path = X.write_data_workbook(model, tmp_path / "all.xlsx")
    wb = load_workbook(path)
    assert wb.sheetnames[0] == "events_flat" and set(X.TABLES) <= set(wb.sheetnames) and "README" in wb.sheetnames
    assert wb["events_flat"].max_row == 12                    # header + 11 events
    assert wb["runs"].max_row == 4
    flat = pd.read_excel(path, sheet_name="events_flat", dtype=str)
    assert flat["is_alarm"].astype(int).sum() == 2


def test_workbook_never_turns_log_text_into_formulas(tmp_path, frames):
    from openpyxl import load_workbook
    r, e, d = (x.copy() for x in frames)
    e.loc[e["id"] == 3, "alarm_code"] = "=HYPERLINK(\"http://evil\",\"x\")"
    r.loc[r["run_id"] == "RUN_A", "filename"] = "=1+1"
    m = M.build_model(r, e, d)
    wb = load_workbook(X.write_data_workbook(m, tmp_path / "x.xlsx"))
    cells = [c for ws in wb for row in ws.iter_rows() for c in row if isinstance(c.value, str) and c.value.startswith("=")]
    assert cells and all(c.data_type == "s" for c in cells)            # stored as text, not as a formula
    assert not [c for ws in wb for row in ws.iter_rows() for c in row if c.data_type == "f"]


def test_workbook_is_blocked_by_failed_validation(tmp_path, frames):
    r, e, d = (x.copy() for x in frames)
    r["alarm_count"] = [1, 9, 0]
    with pytest.raises(X.ExportValidationError):
        X.write_data_workbook(M.build_model(r, e, d), tmp_path / "x.xlsx")
    assert not (tmp_path / "x.xlsx").exists()
