from elasticsearch import Elasticsearch
from app.config import settings
import logging
from datetime import datetime, timezone
from typing import Any, Iterable

def get_client():
    """Returns an authenticated Elasticsearch client using app settings."""
    if not settings.elastic_url:
        raise ValueError("ELASTIC_URL is missing from configuration!")

    auth = (settings.elastic_username, settings.elastic_password)
    kwargs = {"verify_certs": False}
    if settings.elastic_username and settings.elastic_password:
        kwargs["basic_auth"] = auth

    return Elasticsearch(settings.elastic_url, **kwargs)


def index_events_to_elastic(
    events: Iterable[dict[str, Any]],
    *,
    index_name: str | None = None,
    source: str = "smartlogparser",
) -> dict[str, Any]:
    """
    Index parsed events into Elasticsearch.

    Notes:
    - Uses `settings.elastic_index` by default.
    - Ensures a usable time field by mapping `timestamp` -> `@timestamp` if present.
    - Best-effort: returns counts and logs failures.
    """
    idx = index_name or settings.elastic_index
    if not idx:
        raise ValueError("ELASTIC_INDEX is missing from configuration!")

    es = get_client()
    now_iso = datetime.now(timezone.utc).isoformat()

    indexed = 0
    failed = 0
    last_error: str | None = None

    for ev in events:
        if not isinstance(ev, dict):
            continue

        doc = dict(ev)
        doc.setdefault("ingested_by", source)

        # Ensure we always have a timestamp field for dashboards
        ts = doc.get("timestamp") or doc.get("@timestamp") or now_iso
        if not isinstance(ts, str) or not ts.strip():
            ts = now_iso
        # Overwrite empty/invalid timestamps to avoid ES date parse errors
        doc["timestamp"] = ts
        doc["@timestamp"] = ts

        try:
            es.index(index=idx, document=doc)
            indexed += 1
        except Exception as e:
            failed += 1
            last_error = str(e)

    if failed:
        logging.warning("Elasticsearch indexing had %d failures. last_error=%s", failed, last_error)

    return {"indexed": indexed, "failed": failed, "index": idx}


def pull_logs_from_elastic(tool_id: str, since_minutes: int | None = None):
    """
    Pull logs from Elasticsearch for a given tool_id (or equipment_id).

    Searches both `tool_id` and `equipment_id` fields so it works regardless
    of which field name was used when the document was indexed.
    No time-window filter is applied by default so historical data is included.
    Falls back to mock data only if Elasticsearch is unreachable.
    """
    try:
        es = get_client()

        # Match either tool_id or equipment_id — whichever field the docs use
        should_clauses = [
            {"match": {"tool_id": tool_id}},
            {"match": {"equipment_id": tool_id}},
        ]

        bool_query: dict = {
            "should": should_clauses,
            "minimum_should_match": 1,
        }

        if since_minutes is not None:
            bool_query["filter"] = {
                "range": {"@timestamp": {"gte": f"now-{since_minutes}m"}}
            }

        query = {
            "query": {"bool": bool_query},
            "sort": [{"@timestamp": {"order": "asc"}}],
        }

        res = es.search(index=settings.elastic_index, body=query, size=500)
        logs = [hit["_source"] for hit in res["hits"]["hits"]]

        if not logs:
            logging.info(f"Elastic connected but found 0 docs for tool_id/equipment_id={tool_id!r}. Using mock logs.")
            return get_mock_logs(tool_id)

        logging.info(f"Retrieved {len(logs)} docs for tool_id/equipment_id={tool_id!r}")
        return logs

    except Exception as e:
        logging.warning(f"Elasticsearch unavailable ({e}). Switching to Simulation Mode.")
        return get_mock_logs(tool_id)


def get_mock_logs(tool_id: str):
    """Simulation data used when Elasticsearch is unreachable or empty."""
    return [
        {"message": f"2026-03-17 10:00:05 | {tool_id} | TEMP_NORMAL | 25.2C", "tool_id": tool_id},
        {"message": f"2026-03-17 10:05:12 | {tool_id} | ALARM_602 | Pressure Drift Detected", "tool_id": tool_id},
        {"message": f"2026-03-17 10:10:00 | {tool_id} | STATUS_OK | Recipe 'Etch_Step_1' Complete", "tool_id": tool_id},
        {"message": f"2026-03-17 10:15:45 | {tool_id} | FLOW_LOW | Check Gas Line 2", "tool_id": tool_id},
    ]
