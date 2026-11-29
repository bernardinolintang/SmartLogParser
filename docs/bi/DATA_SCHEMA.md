# BI export data schema

Generated from the application database (2 runs, 433 events at generation time). Schema version 1.0.

Every table is produced by `backend/app/bi/exports.py` from the same validated model as the web app and the Excel workbook.

## events_flat.csv

THE ONE BIG TABLE: one row per event with its run's attributes copied on. Start here; it needs no joins.

433 rows x 28 columns at generation time.

| Column | Type | QuickSight type | Definition |
|---|---|---|---|
| `event_id` | string (ID) | **String** | Application event id (events.id). An identifier: keep as String. |
| `run_id` | string (ID) | **String** | Application run id, e.g. RUN_8910574FFA96. An identifier: keep as String. |
| `filename` | string | **String** | Uploaded file name. |
| `source_format` | string | **String** | Detected log format (csv, json, text, xml, kv, parquet, ...). |
| `source_vendor` | string | **String** | Vendor label; 'unknown' when the parser could not tell. |
| `run_status` | string | **String** | Status of the event's run in the application. |
| `run_is_golden` | integer 0/1 | Integer | 1 when the event's run is marked golden. |
| `run_uploaded_at` | datetime (UTC) | Date | When the run was uploaded: yyyy-MM-dd HH:mm:ss. |
| `event_time` | datetime | Date | Usable event timestamp; empty when missing, unparseable or year-less (syslog style). |
| `fab_id` | string (ID) | **String** | Fab id or 'unassigned'. |
| `tool_id` | string (ID) | **String** | Tool id or 'unassigned'. An identifier: keep as String. |
| `tool_type` | string | **String** | etch, deposition, lithography, metrology ... or 'unassigned' (the app's _DEFAULT placeholder). |
| `chamber_id` | string (ID) | **String** | Chamber id or 'unassigned'. |
| `lot_id` | string (ID) | **String** | Lot id as logged (may have leading zeros): keep as String. Empty when absent. |
| `wafer_id` | string (ID) | **String** | Wafer id as logged: keep as String. Empty when absent. |
| `recipe_name` | string | **String** | Recipe name as logged. |
| `event_type` | string | **String** | PARAMETER_READING, ALARM, WARNING, STEP_START, ... |
| `severity` | string | **String** | info, warning, alarm or critical. |
| `alarm_code` | string (code) | **String** | Alarm code as logged, or '(no code)'. Codes can have leading zeros: keep as String. |
| `parameter` | string | **String** | Parameter name as parsed (e.g. rf_power). |
| `unit` | string | **String** | Most common unit for the run/parameter; often empty because many logs carry no unit. |
| `value_text` | string | **String** | The logged value exactly as text (numbers and non-numbers). |
| `numeric_value` | number | Decimal | value_text parsed as a number for PARAMETER_READING events; empty otherwise. |
| `events` | integer | Integer | Actual rows in the events table for this run (reconciled with the stored counter). |
| `is_alarm` | integer 0/1 | Integer | 1 when severity is alarm or critical. Alarm rate = Sum(is_alarm) / Sum(events) x 100. |
| `is_warning` | integer 0/1 | Integer | 1 when severity is warning. |
| `is_numeric_reading` | integer 0/1 | Integer | 1 when numeric_value is present. Use it to filter before taking medians. |
| `parse_status` | string | **String** | ok, llm, partial, low_confidence ... |

## runs.csv

One row per run (an uploaded or streamed log file): size, alarm/warning rates, health score, parse quality, time range.

2 rows x 27 columns at generation time.

| Column | Type | QuickSight type | Definition |
|---|---|---|---|
| `run_id` | string (ID) | **String** | Application run id, e.g. RUN_8910574FFA96. An identifier: keep as String. |
| `filename` | string | **String** | Uploaded file name. |
| `source_format` | string | **String** | Detected log format (csv, json, text, xml, kv, parquet, ...). |
| `source_vendor` | string | **String** | Vendor label; 'unknown' when the parser could not tell. |
| `status` | string | **String** | Run status in the application (processing / completed / failed). |
| `is_golden` | integer 0/1 | Integer | 1 when the run is marked as the golden (reference) run. |
| `needs_review` | integer 0/1 | Integer | 1 when the application flagged the run for review. |
| `uploaded_at` | datetime (UTC) | Date | yyyy-MM-dd HH:mm:ss. Empty when unknown. |
| `tool_type` | string | **String** | etch, deposition, lithography, metrology ... or 'unassigned' (the app's _DEFAULT placeholder). |
| `tool_types` | string | **String** | All assigned tool types in the run, joined with '|'. |
| `events` | integer | Integer | Actual rows in the events table for this run (reconciled with the stored counter). |
| `alarm_events` | integer | Integer | Events with severity alarm or critical. |
| `warning_events` | integer | Integer | Events with severity warning. |
| `alarm_rate_pct` | number 0-100 | Decimal | alarm_events / events x 100. 0 when the run has no events. |
| `warning_rate_pct` | number 0-100 | Decimal | warning_events / events x 100. |
| `health_score` | number 0-1 | Decimal | 1 - alarm_events / events (same formula as /api/bi/kpis). |
| `parse_ok_events` | integer | Integer | Events whose parse_status is 'ok'. |
| `parse_ok_pct` | number 0-100 | Decimal | parse_ok_events / events x 100. |
| `low_confidence_events` | integer | Integer | Events whose parse_status is 'low_confidence'. |
| `numeric_readings` | integer | Integer | PARAMETER_READING events with a numeric value. |
| `distinct_parameters` | integer | Integer | Distinct parameter names in the run. |
| `distinct_tools` | integer | Integer | Distinct assigned tool ids (unassigned is not counted). |
| `null_timestamp_events` | integer | Integer | Events with no usable timestamp (missing, unparseable, or year-less syslog). |
| `time_start` | datetime | Date | Earliest usable event time in the run. |
| `time_end` | datetime | Date | Latest usable event time in the run. |
| `failed_events` | integer | Integer | Lines the parsers could not read at all (failed_events table). |
| `drift_alerts` | integer | Integer | Golden-run drift alerts raised for the run. |

## tool_summary.csv

One row per fab x tool x tool type: runs, events, alarm/warning rates, median events per run.

3 rows x 14 columns at generation time.

| Column | Type | QuickSight type | Definition |
|---|---|---|---|
| `fab_id` | string (ID) | **String** | Fab id or 'unassigned'. |
| `tool_id` | string (ID) | **String** | Tool id or 'unassigned'. An identifier: keep as String. |
| `tool_type` | string | **String** | etch, deposition, lithography, metrology ... or 'unassigned' (the app's _DEFAULT placeholder). |
| `runs` | integer | Integer | Distinct runs. |
| `events` | integer | Integer | Actual rows in the events table for this run (reconciled with the stored counter). |
| `alarm_events` | integer | Integer | Events with severity alarm or critical. |
| `warning_events` | integer | Integer | Events with severity warning. |
| `alarm_rate_pct` | number 0-100 | Decimal | alarm_events / events x 100. 0 when the run has no events. |
| `warning_rate_pct` | number 0-100 | Decimal | warning_events / events x 100. |
| `median_events_per_run` | number | Decimal | Median of the per-run event counts for the group (median, not mean). |
| `distinct_chambers` | integer | Integer | Distinct assigned chamber ids. |
| `distinct_parameters` | integer | Integer | Distinct parameter names in the run. |
| `numeric_readings` | integer | Integer | PARAMETER_READING events with a numeric value. |
| `parse_ok_pct` | number 0-100 | Decimal | parse_ok_events / events x 100. |

## alarm_summary.csv

One row per alarm code over warning/alarm/critical events: counts, runs, tools, first/last seen.

7 rows x 11 columns at generation time.

| Column | Type | QuickSight type | Definition |
|---|---|---|---|
| `alarm_code` | string (code) | **String** | Alarm code as logged, or '(no code)'. Codes can have leading zeros: keep as String. |
| `worst_severity` | string | **String** | Highest severity seen for the code: warning < alarm < critical. |
| `events` | integer | Integer | Actual rows in the events table for this run (reconciled with the stored counter). |
| `alarm_events` | integer | Integer | Events with severity alarm or critical. |
| `warning_events` | integer | Integer | Events with severity warning. |
| `share_of_flagged_events_pct` | number 0-100 | Decimal | Share of all warning/alarm/critical events. |
| `runs` | integer | Integer | Distinct runs. |
| `tools` | integer | Integer | Distinct assigned tool ids that logged the code. |
| `tool_types` | string | **String** | All assigned tool types in the run, joined with '|'. |
| `first_seen` | datetime | Date | Earliest usable timestamp for the code. |
| `last_seen` | datetime | Date | Latest usable timestamp for the code. |

## run_parameter_benchmarks.csv

Long format, one row per run x tool type x parameter: the run's median compared with peer runs and the golden run.

5 rows x 17 columns at generation time.

| Column | Type | QuickSight type | Definition |
|---|---|---|---|
| `run_id` | string (ID) | **String** | Application run id, e.g. RUN_8910574FFA96. An identifier: keep as String. |
| `filename` | string | **String** | Uploaded file name. |
| `source_format` | string | **String** | Detected log format (csv, json, text, xml, kv, parquet, ...). |
| `is_golden` | integer 0/1 | Integer | 1 when the run is marked as the golden (reference) run. |
| `tool_type` | string | **String** | etch, deposition, lithography, metrology ... or 'unassigned' (the app's _DEFAULT placeholder). |
| `parameter` | string | **String** | Parameter name as parsed (e.g. rf_power). |
| `unit` | string | **String** | Most common unit for the run/parameter; often empty because many logs carry no unit. |
| `readings` | integer | Integer | Numeric readings behind the median. |
| `run_median` | number | Decimal | Median of this run's numeric readings for the parameter, in the log's native unit. |
| `run_min` | number | Decimal | Minimum reading. |
| `run_max` | number | Decimal | Maximum reading. |
| `peer_runs` | integer | Integer | Runs of the same tool type that have the parameter (this one included). 1 means no real peers: filter these out. |
| `peer_median` | number | Decimal | Median of the per-run medians over the peer runs. |
| `delta_vs_peer_median_pct` | number | Decimal | (run_median - peer_median) / |peer_median| x 100. Empty when the peer median is 0. |
| `peer_percentile` | number 0-100 | Decimal | Share of peer runs whose median is strictly below this run's. |
| `golden_median` | number | Decimal | Median of the golden runs' medians for the same tool type and parameter. Empty when no golden run has it. |
| `delta_vs_golden_median_pct` | number | Decimal | (run_median - golden_median) / |golden_median| x 100. |

## Notes for QuickSight

* **Start with `events_flat`** (also the first sheet of `slp_bi_data.xlsx`): one row per event, no joins needed. Rates: create a calculated field `sum(is_alarm) / sum(events) * 100`. Do not Sum run-level columns from `runs` across events.
* Identifier and code columns (`run_id`, `tool_id`, `fab_id`, `alarm_code`, ...) must be **String**. QuickSight's automatic 'Change data type' step tends to convert numeric-looking columns to Integer; review it before saving the dataset.
* Rates (`*_pct`) are percentages 0-100, not fractions. `health_score` is a 0-1 fraction.
* `peer_runs = 1` rows in `run_parameter_benchmarks` have no real peers; filter them out of peer comparisons.
* `unassigned` means the application stored its `_DEFAULT` placeholder (tool or chamber was not identified in the log).
* Medians are used for skewed measures (events per run, parameter values). Do not replace them with averages in QuickSight.
