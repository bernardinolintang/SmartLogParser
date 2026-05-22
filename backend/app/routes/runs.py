"""Run management and data retrieval endpoints."""
from __future__ import annotations

import csv
import io
import json

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

from datetime import datetime, UTC

from app.config import settings
from app.database import get_db
from app.models import Run, Event, FailedEvent
from app.security import sanitize_csv_value
from app.services.summary import compute_summary
from app.services.llm_service import parse_lines_with_llm, _get_client, _get_provider
from app.services.normalization import normalize_events
from app.services.validation import validate_events
from app.services.anomaly_service import detect_anomalies_for_run

router = APIRouter(prefix="/api", tags=["runs"])


@router.get("/runs")
def list_runs(
    limit: int = Query(default=200, ge=1, le=5000),
    offset: int = Query(default=0, ge=0),
    status: str | None = None,
    db: Session = Depends(get_db),
):
    q = db.query(Run)
    if status:
        q = q.filter(Run.status == status)
    runs = q.order_by(Run.uploaded_at.desc()).offset(offset).limit(limit).all()
    return [
        {
            "run_id": r.run_id,
            "filename": r.filename,
            "source_format": r.source_format,
            "uploaded_at": str(r.uploaded_at) if r.uploaded_at else None,
            "status": r.status,
            "is_golden": r.is_golden,
            "total_events": r.total_events,
            "alarm_count": r.alarm_count,
            "warning_count": r.warning_count,
            "needs_review": r.needs_review or False,
        }
        for r in runs
    ]


@router.get("/runs/{run_id}")
def get_run(run_id: str, db: Session = Depends(get_db)):
    run = db.query(Run).filter(Run.run_id == run_id).first()
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return {
        "run_id": run.run_id,
        "filename": run.filename,
        "source_format": run.source_format,
        "uploaded_at": str(run.uploaded_at) if run.uploaded_at else None,
        "status": run.status,
        "is_golden": run.is_golden,
        "total_events": run.total_events,
        "alarm_count": run.alarm_count,
        "warning_count": run.warning_count,
        "needs_review": run.needs_review or False,
    }


@router.get("/runs/{run_id}/events")
def get_events(
    run_id: str,
    tool_id: str | None = None,
    chamber_id: str | None = None,
    severity: str | None = None,
    parameter: str | None = None,
    limit: int = Query(default=5000, le=50000),
    offset: int = 0,
    db: Session = Depends(get_db),
):
    q = db.query(Event).filter(Event.run_id == run_id)
    if tool_id:
        q = q.filter(Event.tool_id == tool_id)
    if chamber_id:
        q = q.filter(Event.chamber_id == chamber_id)
    if severity:
        q = q.filter(Event.severity == severity)
    if parameter:
        q = q.filter(Event.parameter == parameter)

    events = q.offset(offset).limit(limit).all()
    return [_event_to_dict(e) for e in events]


@router.get("/runs/{run_id}/alarms")
def get_alarms(run_id: str, db: Session = Depends(get_db)):
    alarms = (
        db.query(Event)
        .filter(Event.run_id == run_id, Event.severity.in_(["alarm", "critical"]))
        .all()
    )
    return [_event_to_dict(e) for e in alarms]


@router.get("/runs/{run_id}/summary")
def get_summary(run_id: str, db: Session = Depends(get_db)):
    run = db.query(Run).filter(Run.run_id == run_id).first()
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return compute_summary(db, run_id)


@router.get("/runs/{run_id}/anomalies")
def get_anomalies(run_id: str, db: Session = Depends(get_db)):
    """Detect Z-score and rolling-drift anomalies for all sensor readings in a run."""
    run = db.query(Run).filter(Run.run_id == run_id).first()
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return detect_anomalies_for_run(run_id, db)


@router.get("/runs/{run_id}/timeseries")
def get_timeseries(
    run_id: str,
    parameter: str | None = None,
    db: Session = Depends(get_db),
):
    q = db.query(Event).filter(
        Event.run_id == run_id,
        Event.event_type == "PARAMETER_READING",
    )
    if parameter:
        q = q.filter(Event.parameter == parameter)

    events = q.order_by(Event.timestamp).all()
    return [
        {
            "timestamp": e.timestamp,
            "parameter": e.parameter,
            "value": e.value,
            "unit": e.unit,
            "tool_id": e.tool_id,
            "chamber_id": e.chamber_id,
            "recipe_step": e.recipe_step,
        }
        for e in events
    ]


@router.get("/runs/{run_id}/timeline")
def get_timeline(run_id: str, db: Session = Depends(get_db)):
    events = (
        db.query(Event)
        .filter(Event.run_id == run_id)
        .order_by(Event.timestamp)
        .all()
    )
    return [_event_to_dict(e) for e in events]


@router.get("/runs/{run_id}/health")
def get_health(run_id: str, db: Session = Depends(get_db)):
    events = db.query(Event).filter(Event.run_id == run_id).all()
    total = len(events)
    alarms = sum(1 for e in events if e.severity in ("alarm", "critical"))
    warnings = sum(1 for e in events if e.severity == "warning")
    chambers = set(e.chamber_id for e in events if e.chamber_id)
    return {
        "total_events": total,
        "alarm_count": alarms,
        "warning_count": warnings,
        "chambers": sorted(chambers),
        "health_score": round(1.0 - (alarms / total) if total else 1.0, 3),
    }


@router.get("/runs/{run_id}/download/csv")
def download_csv(run_id: str, db: Session = Depends(get_db)):
    events = db.query(Event).filter(Event.run_id == run_id).all()
    if not events:
        raise HTTPException(status_code=404, detail="No events found")

    buf = io.StringIO()
    cols = [
        "timestamp", "fab_id", "tool_id", "tool_type", "chamber_id",
        "recipe_name", "recipe_step", "event_type", "parameter",
        "value", "unit", "alarm_code", "severity", "message",
    ]
    writer = csv.DictWriter(buf, fieldnames=cols)
    writer.writeheader()
    for e in events:
        row = {c: sanitize_csv_value(str(getattr(e, c) or "")) for c in cols}
        writer.writerow(row)

    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename={run_id}.csv"},
    )


@router.get("/runs/{run_id}/download/json")
def download_json(run_id: str, db: Session = Depends(get_db)):
    events = db.query(Event).filter(Event.run_id == run_id).all()
    if not events:
        raise HTTPException(status_code=404, detail="No events found")

    data = [_event_to_dict(e) for e in events]
    content = json.dumps(data, indent=2)
    return StreamingResponse(
        io.StringIO(content),
        media_type="application/json",
        headers={"Content-Disposition": f"attachment; filename={run_id}.json"},
    )


_SENTINEL = "_DEFAULT"


def _clean(val: str | None) -> str:
    """Replace sentinel values with empty strings for UI display."""
    return "" if val == _SENTINEL else (val or "")


def _event_to_dict(e: Event) -> dict:
    return {
        "id": e.id,
        "run_id": e.run_id,
        "timestamp": e.timestamp,
        "fab_id": _clean(e.fab_id),
        "tool_id": _clean(e.tool_id),
        "tool_type": _clean(e.tool_type),
        "chamber_id": _clean(e.chamber_id),
        "module_id": e.module_id,
        "lot_id": e.lot_id,
        "wafer_id": e.wafer_id,
        "recipe_name": e.recipe_name,
        "recipe_step": e.recipe_step,
        "event_type": e.event_type,
        "parameter": e.parameter,
        "value": e.value,
        "unit": e.unit,
        "alarm_code": e.alarm_code,
        "severity": e.severity,
        "message": e.message,
        "parse_status": e.parse_status,
        "parser_version": e.parser_version,
    }


@router.get("/runs/{run_id}/reprocess-needed")
def reprocess_needed(
    run_id: str,
    min_version: str = Query(..., description="Minimum parser version (e.g. 1.1.0)"),
    db: Session = Depends(get_db),
):
    """Return count and run_ids of events created by a parser version older than min_version."""
    events = (
        db.query(Event.run_id, Event.parser_version)
        .filter(Event.run_id == run_id, Event.parser_version < min_version)
        .all()
    )
    affected_run_ids = list({e.run_id for e in events})
    return {
        "count": len(events),
        "affected_run_ids": affected_run_ids,
        "min_version": min_version,
    }


@router.get("/runs/{run_id}/failed")
def get_failed_events(run_id: str, db: Session = Depends(get_db)):
    """Return all events in the dead letter queue for this run."""
    records = db.query(FailedEvent).filter(FailedEvent.run_id == run_id).all()
    return {
        "count": len(records),
        "failed_events": [
            {
                "id": r.id,
                "raw_line": r.raw_line,
                "raw_line_number": r.raw_line_number,
                "error": r.error,
                "retry_count": r.retry_count,
                "parser_version": r.parser_version,
                "created_at": str(r.created_at) if r.created_at else None,
                "last_retry_at": str(r.last_retry_at) if r.last_retry_at else None,
            }
            for r in records
        ],
    }


@router.post("/runs/{run_id}/retry-failed")
def retry_failed_events(run_id: str, db: Session = Depends(get_db)):
    """Re-run LLM fallback on failed events (up to retry_count < 3)."""
    candidates = (
        db.query(FailedEvent)
        .filter(FailedEvent.run_id == run_id, FailedEvent.retry_count < 3)
        .all()
    )
    if not candidates:
        return {"succeeded": 0, "still_failing": 0}

    lines = [r.raw_line or "" for r in candidates]
    llm_results = parse_lines_with_llm(lines, run_id)

    succeeded = 0
    still_failing = 0
    now = datetime.now(UTC)

    for idx, record in enumerate(candidates):
        if idx < len(llm_results) and llm_results[idx]:
            raw = llm_results[idx]
            raw["run_id"] = run_id
            normalized = normalize_events([raw])
            validated = validate_events(normalized)
            if validated and validated[0].get("parse_status") != "failed":
                e = validated[0]
                db.add(Event(
                    run_id=run_id,
                    timestamp=e.get("timestamp"),
                    fab_id=e.get("fab_id", "_DEFAULT"),
                    tool_id=e.get("tool_id", "_DEFAULT"),
                    tool_type=e.get("tool_type", "_DEFAULT"),
                    chamber_id=e.get("chamber_id", "_DEFAULT"),
                    module_id=e.get("module_id"),
                    lot_id=e.get("lot_id"),
                    wafer_id=e.get("wafer_id"),
                    recipe_name=e.get("recipe_name"),
                    recipe_step=e.get("recipe_step"),
                    event_type=e.get("event_type", "PARAMETER_READING"),
                    event_subtype=e.get("event_subtype"),
                    parameter=e.get("parameter"),
                    value=e.get("value"),
                    unit=e.get("unit"),
                    alarm_code=e.get("alarm_code"),
                    severity=e.get("severity", "info"),
                    message=e.get("message"),
                    raw_line=record.raw_line,
                    raw_line_number=record.raw_line_number,
                    parse_status="ok",
                    parser_version=settings.parser_version,
                ))
                db.delete(record)
                succeeded += 1
                continue
        record.retry_count += 1
        record.last_retry_at = now
        still_failing += 1

    db.commit()
    return {"succeeded": succeeded, "still_failing": still_failing}


# ---------- Cross-vendor comparison LLM analysis ----------

class CompareParamItem(BaseModel):
    parameter: str
    avgA: float | None = None
    avgB: float | None = None
    diff: float | None = None
    minA: float | None = None
    maxA: float | None = None
    minB: float | None = None
    maxB: float | None = None
    unit: str | None = None


class CompareAnalyzeRequest(BaseModel):
    nameA: str
    nameB: str
    comparisons: list[CompareParamItem]


@router.post("/compare/analyze")
def analyze_compare(payload: CompareAnalyzeRequest):
    """Generate an LLM-based analysis of a cross-vendor comparison result."""
    provider = _get_provider()

    # Build a compact summary of the comparison data for the prompt
    flagged = [c for c in payload.comparisons if c.diff is not None and abs(c.diff) > 10]
    ok = [c for c in payload.comparisons if c.diff is not None and abs(c.diff) <= 10]
    missing = [c for c in payload.comparisons if c.diff is None]

    rows = []
    for c in sorted(payload.comparisons, key=lambda x: abs(x.diff or 0), reverse=True)[:20]:
        a_str = f"{c.avgA:.3f}" if c.avgA is not None else "N/A"
        b_str = f"{c.avgB:.3f}" if c.avgB is not None else "N/A"
        diff_str = f"{c.diff:+.1f}%" if c.diff is not None else "missing"
        unit_str = f" {c.unit}" if c.unit else ""
        rows.append(f"  {c.parameter}: A={a_str}{unit_str}, B={b_str}{unit_str}, Δ={diff_str}")

    table_text = "\n".join(rows) if rows else "  (no numeric parameters)"

    system_prompt = (
        "You are a semiconductor process engineer with deep expertise in fab equipment analysis. "
        "You analyze parameter comparison data between two equipment logs and provide actionable insights. "
        "Be concise, specific, and practical. Use engineering terminology appropriately. "
        "Focus on what matters for yield, reliability, and process control."
    )

    user_prompt = f"""Analyze this cross-vendor equipment log comparison:

Log A: {payload.nameA}
Log B: {payload.nameB}

Parameter comparison (top deviations shown first):
{table_text}

Summary: {len(flagged)} parameters with >10% deviation, {len(ok)} within tolerance, {len(missing)} missing from one log.

Provide a structured analysis with these sections:
1. OVERALL VERDICT: Which log/tool shows better process stability and why (2-3 sentences)
2. KEY FINDINGS: 3-5 bullet points on the most significant parameter differences and what they indicate
3. RECOMMENDATION: Which tool/log should be preferred and under what conditions
4. RISK FLAGS: Any parameters that suggest process drift, calibration issues, or maintenance needs

Keep the total response under 350 words. Be direct and actionable."""

    try:
        if provider == "groq":
            client = _get_client()
            if client is None:
                raise HTTPException(status_code=503, detail="LLM not configured")
            response = client.chat.completions.create(
                model=settings.llm_model,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                temperature=0.3,
                max_tokens=600,
            )
            analysis_text = response.choices[0].message.content.strip()
        elif provider == "ollama":
            import requests as req
            resp = req.post(
                f"{settings.ollama_url}/api/chat",
                json={
                    "model": settings.llm_model,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    "stream": False,
                },
                timeout=60,
            )
            resp.raise_for_status()
            analysis_text = resp.json()["message"]["content"].strip()
        else:
            raise HTTPException(status_code=503, detail="No LLM provider configured")

        return {
            "analysis": analysis_text,
            "flagged_count": len(flagged),
            "ok_count": len(ok),
            "missing_count": len(missing),
        }

    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"LLM analysis failed: {exc}") from exc
