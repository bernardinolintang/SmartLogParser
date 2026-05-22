import json
import logging
import uuid
from datetime import datetime, timezone

from app.services.elastic_ingestor import pull_logs_from_elastic
from app.services.splunk_service import push_event_to_splunk
from app.database import SessionLocal
from app.models import Run, Event
from app.config import settings


_VALID_SEVERITIES = {"info", "warning", "alarm", "critical"}
_VALID_EVENT_TYPES = {
    "PROCESS_START", "PROCESS_END", "STEP_START", "STEP_END",
    "PARAMETER_READING", "ALARM", "WARNING", "STATE_CHANGE",
    "PROCESS_ABORT", "DRIFT_WARNING", "INFO", "sensor",
}


def _coerce_event(doc: dict, run_id: str) -> dict:
    """
    Map an Elasticsearch document to the Event schema.

    Handles both documents indexed by this app (with tool_id) and
    documents indexed externally (with equipment_id, or other field names).
    """
    # Resolve tool id — support both field names
    tool_id = (
        doc.get("tool_id")
        or doc.get("equipment_id")
        or "_DEFAULT"
    )

    # Timestamp — prefer @timestamp, fall back to timestamp field
    ts = doc.get("@timestamp") or doc.get("timestamp") or ""
    if not isinstance(ts, str):
        ts = str(ts)

    raw_severity = str(doc.get("severity") or "info").lower()
    severity = raw_severity if raw_severity in _VALID_SEVERITIES else "info"

    raw_etype = str(doc.get("event_type") or "PARAMETER_READING").upper()
    event_type = raw_etype if raw_etype in _VALID_EVENT_TYPES else "PARAMETER_READING"

    # If severity=alarm/critical but event_type wasn't marked, upgrade it
    if severity in ("alarm", "critical") and event_type not in ("ALARM", "PROCESS_ABORT"):
        event_type = "ALARM"
    elif severity == "warning" and event_type == "PARAMETER_READING":
        event_type = "WARNING"

    return {
        "run_id": run_id,
        "timestamp": ts,
        "fab_id": doc.get("fab_id") or "_DEFAULT",
        "tool_id": tool_id,
        "tool_type": doc.get("tool_type") or "_DEFAULT",
        "chamber_id": doc.get("chamber_id") or "_DEFAULT",
        "module_id": doc.get("module_id"),
        "lot_id": doc.get("lot_id"),
        "wafer_id": doc.get("wafer_id"),
        "recipe_name": doc.get("recipe_name") or doc.get("recipe_id"),
        "recipe_step": doc.get("recipe_step") or doc.get("step_id"),
        "event_type": event_type,
        "parameter": doc.get("parameter") or doc.get("parameter_test_precise") or "",
        "value": str(doc.get("value") or ""),
        "unit": doc.get("unit"),
        "alarm_code": doc.get("alarm_code"),
        "severity": severity,
        "message": doc.get("message"),
        "parse_status": "ok",
        "parser_version": settings.parser_version,
    }


def bridge_elastic_to_parser(tool_id: str):
    """
    Pull documents from Elasticsearch for the given tool_id / equipment_id,
    map them directly to Event rows (no re-parsing), and save as one Run.
    """
    raw_logs = pull_logs_from_elastic(tool_id)
    if not raw_logs:
        return {"status": "No logs found in Elasticsearch for that tool ID", "run_ids": [], "first_run_id": None}

    run_id = f"RUN_{uuid.uuid4().hex[:12].upper()}"
    db = SessionLocal()

    try:
        run = Run(
            run_id=run_id,
            filename=f"elastic_sync_{tool_id}.log",
            source_format="elasticsearch",
            source_vendor="elasticsearch",
            status="processing",
        )
        db.add(run)
        db.flush()

        db_events = []
        for doc in raw_logs:
            try:
                ev = _coerce_event(doc, run_id)
                db_events.append(Event(
                    run_id=run_id,
                    timestamp=ev["timestamp"],
                    fab_id=ev["fab_id"],
                    tool_id=ev["tool_id"],
                    tool_type=ev["tool_type"],
                    chamber_id=ev["chamber_id"],
                    module_id=ev["module_id"],
                    lot_id=ev["lot_id"],
                    wafer_id=ev["wafer_id"],
                    recipe_name=ev["recipe_name"],
                    recipe_step=ev["recipe_step"],
                    event_type=ev["event_type"],
                    parameter=ev["parameter"],
                    value=ev["value"],
                    unit=ev["unit"],
                    alarm_code=ev["alarm_code"],
                    severity=ev["severity"],
                    message=ev["message"],
                    parse_status=ev["parse_status"],
                    parser_version=ev["parser_version"],
                ))
            except Exception as exc:
                logging.warning(f"Skipped one ES doc: {exc}")

        if not db_events:
            db.rollback()
            return {"status": "Elasticsearch returned docs but none could be mapped to events", "run_ids": [], "first_run_id": None}

        db.add_all(db_events)

        alarm_count = sum(1 for e in db_events if e.severity in ("alarm", "critical"))
        warning_count = sum(1 for e in db_events if e.severity == "warning")
        run.status = "completed"
        run.total_events = len(db_events)
        run.alarm_count = alarm_count
        run.warning_count = warning_count
        db.commit()

        logging.info(f"Elastic sync: saved {len(db_events)} events as run {run_id}")

        try:
            push_event_to_splunk({"run_id": run_id, "events": [e.__dict__ for e in db_events]})
        except Exception:
            pass

        return {
            "status": f"Synced {len(db_events)} events from Elasticsearch",
            "run_ids": [run_id],
            "first_run_id": run_id,
        }

    except Exception as exc:
        db.rollback()
        logging.error(f"bridge_elastic_to_parser failed: {exc}")
        return {"status": f"Sync failed: {exc}", "run_ids": [], "first_run_id": None}
    finally:
        db.close()