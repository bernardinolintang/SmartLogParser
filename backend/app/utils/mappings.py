"""Canonical name mappings for cross-vendor normalization."""

from __future__ import annotations

import re

# Tier-1 exact-match shortcuts — representative vendor variants.
# Tier-2 (case/separator folding) catches all other casing permutations
# automatically, so we only need one canonical form per family here.
PARAMETER_MAP: dict[str, str] = {
    # temperature family
    "temp":                "temperature",
    "temperature":         "temperature",
    "temp_c":              "temperature",
    "chamber_temperature": "temperature",
    # pressure family
    "press":               "pressure",
    "pressure":            "pressure",
    "pressure_torr":       "pressure",
    "chamber_pressure":    "pressure",
    # rf_power family
    "rf_power":            "rf_power",
    "rf_power_w":          "rf_power",
    "power_rf":            "rf_power",
    # gas_flow family
    "gas_flow":            "gas_flow",
    "gas_flow_cf4":        "gas_flow",
    # standalone
    "power":               "power",
    "laser_power":         "laser_power",
    "humidity":            "humidity",
    "vibration":           "vibration",
    "wavelength":          "wavelength",
}

# Tier-2 lookup: all PARAMETER_MAP keys reduced to [a-z0-9_]
_NORMALIZED_PARAMETER_MAP: dict[str, str] = {
    re.sub(r"[^a-z0-9]+", "_", k.strip().lower()).strip("_"): v
    for k, v in PARAMETER_MAP.items()
}

# Closed set of valid output names — used as a guardrail for Tier-4 LLM responses.
CANONICAL_PARAMETERS: frozenset[str] = frozenset(PARAMETER_MAP.values())

# ---------------------------------------------------------------------------
# Event / severity / alarm / tool maps — all keyed in lowercase so callers
# can normalise with a single .lower() before lookup.
# ---------------------------------------------------------------------------

EVENT_TYPE_MAP: dict[str, str] = {
    "sensor":                       "PARAMETER_READING",
    "alarm":                        "ALARM",
    "warning":                      "WARNING",
    "info":                         "INFO",
    "step_start":                   "STEP_START",
    "step_end":                     "STEP_END",
    "process_start":                "PROCESS_START",
    "process_end":                  "PROCESS_END",
    "process_abort":                "PROCESS_ABORT",
    "state_change":                 "STATE_CHANGE",
    "drift_warning":                "DRIFT_WARNING",
    # natural-language variants found in log messages
    "start process":                "PROCESS_START",
    "process started":              "PROCESS_START",
    "process aborted":              "PROCESS_ABORT",
    "alarm triggered":              "ALARM",
    "temperature drift detected":   "DRIFT_WARNING",
}

SEVERITY_MAP: dict[str, str] = {
    "info":     "info",
    "warning":  "warning",
    "alarm":    "alarm",
    "critical": "critical",
}

ALARM_SEVERITY: dict[str, str] = {
    # raw vendor codes
    "VACUUM_FAILURE":  "critical",
    "TEMP_SPIKE":      "warning",
    "LOW_PRESSURE":    "warning",
    "RF_POWER_FAULT":  "critical",
    "GAS_LEAK":        "critical",
    "OVER_TEMP":       "alarm",
    # canonical codes (post-normalization) — kept so both raw and
    # normalized lookups succeed after normalize_alarm_code() runs.
    "VACUUM_FAULT":    "critical",
    "PRESSURE_LOW":    "warning",
    "TEMP_HIGH":       "warning",
    "RF_INTERLOCK":    "critical",
}

ALARM_CODE_MAP: dict[str, str] = {
    "VACUUM_FAILURE": "VACUUM_FAULT",
    "VAC_FAIL":       "VACUUM_FAULT",
    "VAC_FAULT":      "VACUUM_FAULT",
    "LOW_PRESSURE":   "PRESSURE_LOW",
    "PRESS_LOW":      "PRESSURE_LOW",
    "TEMP_SPIKE":     "TEMP_HIGH",
    "OVER_TEMP":      "TEMP_HIGH",
    "RF_POWER_FAULT": "RF_INTERLOCK",
    "RF_FAULT":       "RF_INTERLOCK",
}

# Uppercase substrings to scan for inside tool IDs.
TOOL_TYPE_KEYWORDS: dict[str, str] = {
    "ETCH":  "etch",
    "DEP":   "deposition",
    "CVD":   "deposition",
    "PVD":   "deposition",
    "LITHO": "lithography",
    "EUV":   "lithography",
    "SCAN":  "lithography",
    "METRO": "metrology",
}


# ---------------------------------------------------------------------------
# Normalisation helpers (Tiers 1-3 only — Tier 4 lives in normalization.py)
# ---------------------------------------------------------------------------

def normalize_parameter(name: str) -> str:
    """Tiers 1-3 deterministic normalisation."""
    raw = (name or "").strip()
    if not raw:
        return "value"

    # Tier 1 — exact match
    if raw in PARAMETER_MAP:
        return PARAMETER_MAP[raw]

    # Tier 2 — fold case and separators, then look up
    norm = re.sub(r"[^a-z0-9]+", "_", raw.lower()).strip("_")
    if norm in _NORMALIZED_PARAMETER_MAP:
        return _NORMALIZED_PARAMETER_MAP[norm]

    # Tier 3 — regex / semantic rules for indexed and vendor-varied names
    if re.match(r"^t(emp(erature)?)?(_?sensor)?_?\d*$", norm) or "chamber_temp" in norm:
        return "temperature"
    if norm.startswith("press") or "pressure" in norm or re.match(r"^p(_?chamber)?_?\d*$", norm):
        return "pressure"
    if ("rf" in norm and "power" in norm) or norm.startswith("rfp"):
        return "rf_power"
    if "gas" in norm and "flow" in norm:
        return "gas_flow"
    if norm.startswith("pedestal_power") or norm == "ped_power":
        return "pedestal_power"

    return norm


def normalize_event_type(raw: str) -> str:
    key = (raw or "").lower()
    if key in EVENT_TYPE_MAP:
        return EVENT_TYPE_MAP[key]
    # Pre-normalised tokens like "PROCESS_START" pass through uppercase.
    return raw.upper()


def normalize_severity(raw: str) -> str:
    return SEVERITY_MAP.get((raw or "").lower(), "info")


def normalize_alarm_code(code: str | None) -> str | None:
    if not code:
        return None
    norm = re.sub(r"[^A-Z0-9]+", "_", code.upper()).strip("_")
    return ALARM_CODE_MAP.get(norm, norm)


def infer_severity_from_alarm_code(code: str | None) -> str | None:
    normalized = normalize_alarm_code(code)
    if not normalized:
        return None
    return ALARM_SEVERITY.get(normalized)


def infer_tool_type(tool_id: str) -> str:
    upper = tool_id.upper()
    for keyword, tool_type in TOOL_TYPE_KEYWORDS.items():
        if keyword in upper:
            return tool_type
    return "unknown"
