"""Main parser orchestrator.

Flow:
    detect format -> deterministic parse -> normalize -> validate
    -> LLM fallback for partial events -> store in DB -> compute summary
"""
from __future__ import annotations

import uuid
import logging

from sqlalchemy.orm import Session

from app.config import settings
from app.models import Run, Event, FailedEvent
from app.services.format_detector import detect_format_with_confidence
from app.services.normalization import normalize_events
from app.services.validation import validate_events
from app.services.llm_service import enhance_partial_events, classify_log_format_with_llm
from app.services.deduplication import deduplicate_event_dicts
from app.services.summary import compute_summary
from app.parsers import (
    parse_json,
    parse_xml,
    parse_csv,
    parse_kv,
    parse_syslog,
    parse_text,
    parse_hex,
    parse_binary,
    parse_parquet,
)

logger = logging.getLogger(__name__)

_PARSER_MAP = {
    "json": parse_json,
    "xml": parse_xml,
    "csv": parse_csv,
    "kv": parse_kv,
    "syslog": parse_syslog,
    "text": parse_text,
    "hex": parse_hex,
    "binary": parse_binary,
    "parquet": parse_parquet,
}


def parse_file(content: str, filename: str, db: Session, raw_bytes: bytes | None = None) -> dict:
    """Full parse pipeline: detect -> parse -> normalize -> validate -> LLM -> store."""
    run_id = f"RUN_{uuid.uuid4().hex[:12].upper()}"

    fmt, confidence, ambiguous = detect_format_with_confidence(content, raw_bytes, filename)
    logger.info(
        "Detected format: %s (confidence=%.2f, ambiguous=%s) for %s",
        fmt, confidence, ambiguous, filename,
    )

    needs_review = ambiguous or confidence < 0.6
    if needs_review:
        logger.warning(
            "Low-confidence or ambiguous format for %s (confidence=%.2f, ambiguous=%s)",
            filename, confidence, ambiguous,
        )

    run = Run(
        run_id=run_id,
        filename=filename,
        source_format=fmt,
        status="processing",
        needs_review=needs_review,
    )
    db.add(run)
    db.commit()

    try:
        parser_fn = _PARSER_MAP.get(fmt, parse_text)
        raw_events = _invoke_parser(parser_fn, content, run_id, raw_bytes)

        # Recovery path for malformed or mislabeled files:
        # 1) try alternate deterministic parsers, 2) ask LLM for likely format.
        if not raw_events and content.strip():
            logger.warning("No events parsed with detected format '%s' for %s; trying recovery", fmt, filename)

            best_fmt = fmt
            best_events = raw_events
            for candidate_fmt, candidate_parser in _PARSER_MAP.items():
                if candidate_fmt == fmt:
                    continue
                candidate_events = _invoke_parser(candidate_parser, content, run_id, raw_bytes)
                if len(candidate_events) > len(best_events):
                    best_fmt = candidate_fmt
                    best_events = candidate_events

            if best_events:
                fmt = best_fmt
                raw_events = best_events
                logger.info("Recovery parser selected format '%s' for %s", fmt, filename)
            else:
                llm_fmt = classify_log_format_with_llm(content)
                if llm_fmt and llm_fmt in _PARSER_MAP and llm_fmt != fmt:
                    llm_events = _invoke_parser(_PARSER_MAP[llm_fmt], content, run_id, raw_bytes)
                    if llm_events:
                        fmt = llm_fmt
                        raw_events = llm_events
                        logger.info("LLM format classification selected '%s' for %s", fmt, filename)

        normalized = normalize_events(raw_events)
        validated = validate_events(normalized)

        partial_count = sum(1 for e in validated if e.get("parse_status") == "partial")
        if partial_count > 0:
            logger.info("Sending %d partial events to LLM fallback", partial_count)
            validated = enhance_partial_events(validated, run_id)
            validated = normalize_events(validated)
            validated = validate_events(validated)

        unique_events, dropped_duplicates, _ = deduplicate_event_dicts(validated)
        if dropped_duplicates > 0:
            logger.info("Dropped %d duplicate events in run %s", dropped_duplicates, run_id)

        # Route failed events to the dead letter queue
        failed_records = []
        good_events = []
        for e in unique_events:
            if e.get("parse_status") == "failed":
                failed_records.append(FailedEvent(
                    run_id=run_id,
                    raw_line=e.get("raw_line"),
                    raw_line_number=e.get("raw_line_number"),
                    error=e.get("parse_error", "unknown"),
                    parser_version=settings.parser_version,
                ))
            else:
                good_events.append(e)

        if failed_records:
            db.add_all(failed_records)
            logger.info("Routed %d events to dead letter queue for run %s", len(failed_records), run_id)

        event_parse_status = "low_confidence" if needs_review else None

        db_events = []
        for e in good_events:
            status = event_parse_status if needs_review else e.get("parse_status", "complete")
            db_events.append(Event(
                run_id=e.get("run_id", run_id),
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
                raw_line=e.get("raw_line"),
                raw_line_number=e.get("raw_line_number"),
                parse_status=status,
                parse_error=e.get("parse_error"),
                parser_version=settings.parser_version,
            ))

        db.add_all(db_events)

        alarm_count = sum(1 for e in db_events if e.severity in ("alarm", "critical"))
        warning_count = sum(1 for e in db_events if e.severity == "warning")
        llm_enriched_count = sum(1 for e in db_events if e.parse_status == "llm")

        run.status = "completed"
        run.total_events = len(db_events)
        run.alarm_count = alarm_count
        run.warning_count = warning_count
        db.commit()

        summary = compute_summary(db, run_id)

        frontend_events = []
        for e in db_events:
            frontend_events.append({
                "timestamp": e.timestamp or "",
                "fab_id": e.fab_id,
                "tool_id": e.tool_id,
                "tool_type": e.tool_type or "unknown",
                "chamber_id": e.chamber_id,
                "module_id": e.module_id,
                "lot_id": e.lot_id,
                "wafer_id": e.wafer_id,
                "recipe_name": e.recipe_name or "",
                "recipe_step": e.recipe_step or "",
                "event_type": _event_type_to_frontend(e.event_type),
                "parameter": e.parameter or "",
                "value": e.value or "",
                "unit": e.unit,
                "alarm_code": e.alarm_code,
                "severity": e.severity or "info",
                "message": e.message,
                "run_id": e.run_id,
                "equipment_id": e.tool_id,
                "step_id": e.recipe_step,
                "recipe_id": e.recipe_name,
                "parse_status": e.parse_status,
            })

        return {
            "run_id": run_id,
            "format": fmt,
            "format_confidence": round(confidence, 3),
            "format_ambiguous": ambiguous,
            "needs_review": needs_review,
            "events": frontend_events,
            "rawContent": content,
            "summary": summary,
            "rawPreview": content[:500],
            "filename": filename,
            "total_events": len(db_events),
            "alarm_count": alarm_count,
            "warning_count": warning_count,
            "duplicates_dropped": dropped_duplicates,
            "failed_events": len(failed_records),
            "llm_enriched_count": llm_enriched_count,
            "status": "completed",
        }

    except Exception as exc:
        logger.exception("Parse failed for %s", filename)
        run.status = "failed"
        db.commit()
        raise exc


def _event_type_to_frontend(et: str) -> str:
    mapping = {
        "PARAMETER_READING": "sensor",
        "ALARM": "alarm",
        "WARNING": "warning",
        "STEP_START": "step_start",
        "STEP_END": "step_end",
        "PROCESS_START": "process_start",
        "PROCESS_END": "process_end",
        "PROCESS_ABORT": "alarm",
        "DRIFT_WARNING": "warning",
        "INFO": "info",
        "STATE_CHANGE": "info",
    }
    return mapping.get(et, "info")


def _invoke_parser(parser_fn, content: str, run_id: str, raw_bytes: bytes | None) -> list[dict]:
    if parser_fn is parse_binary or parser_fn is parse_parquet:
        return parser_fn(content, run_id, raw_bytes)
    return parser_fn(content, run_id)
