# Amazon QuickSight setup (SmartLogParser BI module)

> **Status honesty.** The export script and its validation are tested (`backend/tests_bi`). The QuickSight console steps
> below follow AWS's documentation but **have not been run by the author against a real AWS account**. Console labels
> can differ slightly by edition and date. Embedding (Part 2) is written but untested against real AWS.

## Part 1: get the data into QuickSight (no code deployment needed)

### 1. Create the four CSVs

```powershell
python scripts/export_bi_data.py --schema-doc docs/bi/DATA_SCHEMA.md
```

This reads whichever database `DATABASE_URL` points at (SQLite by default), validates it, and writes `bi_exports/`:

| File | What it is |
|---|---|
| **`events_flat.csv`** | **The one big table**: one row per event, with its run's attributes copied on. Start here. No joins. |
| **`slp_bi_data.xlsx`** | The same data as an Excel workbook: `events_flat` is the first sheet, then `runs`, `tool_summary`, `alarm_summary`, `run_parameter_benchmarks`, `README`. Static values, no formulas. |
| `runs.csv`, `tool_summary.csv`, `alarm_summary.csv`, `run_parameter_benchmarks.csv` | Optional pre-aggregated tables. |
| `manifests/`, `export_metadata.json` | S3 manifests; row counts and SHA-256 checksums. |

If any validation check fails, nothing is written.

**Simplest path: one dataset from `events_flat.csv`.** Prefer the CSV over the xlsx: QuickSight reads exactly one
sheet of a workbook, and a CSV keeps the column types you set. The xlsx is for humans opening the data in Excel.
The more logs you have uploaded to the app first, the more meaningful the dashboard is.

### 2. Sign in to QuickSight

* New account: <https://quicksight.aws.amazon.com/sn/start>
* Existing account: <https://quicksight.aws.amazon.com/>
* Use the same AWS **region** you will later put in `AWS_REGION` (top-right region selector).
* Embedding dashboards for registered users generally needs the **Enterprise** edition. Check
  [QuickSight pricing](https://aws.amazon.com/quicksight/pricing/) before you subscribe; this is a paid service.

### 3. Create the dataset (once for `events_flat.csv`; repeat only if you want the extra tables)

> If your console looks like the newer **Amazon Quick** layout (left menu: Chat, Search, Feed, Library, Apps, Spaces,
> Dashboards, More), the dataset list is under **Data**, tab **Datasets**, button **Create dataset**. You may already
> have datasets there from another project (for example `companies.csv`); do not reuse them, create new ones named `slp_...`.

1. **Data**, tab **Datasets**, **Create dataset** (older console: **Datasets**, **New dataset**), then **Upload a file**.
2. Choose the CSV from `bi_exports/`. QuickSight shows a preview: **Next**, then **Edit settings and prepare data**.
   (AWS guide: [Creating a dataset from a file](https://docs.aws.amazon.com/quicksight/latest/user/create-a-data-source-file.html))
3. **Fix the data types before saving.** QuickSight adds an automatic step called *Changed data type* that converts
   numeric-looking columns to Integer. Open that step and review it. These columns must be **String**
   (field menu, **Change data type**, **String**; AWS guide: [Changing a field data type](https://docs.aws.amazon.com/quicksight/latest/user/changing-a-field-data-type.html)):

   | Dataset | Must be String |
   |---|---|
   | `events_flat` | `event_id`, `run_id`, `filename`, `source_format`, `source_vendor`, `run_status`, `fab_id`, `tool_id`, `tool_type`, `chamber_id`, `lot_id`, `wafer_id`, `recipe_name`, `event_type`, `severity`, `alarm_code`, `parameter`, `unit`, `value_text`, `parse_status` |
   | `runs` | `run_id`, `filename`, `source_format`, `source_vendor`, `status`, `tool_type`, `tool_types` |
   | `tool_summary` | `fab_id`, `tool_id`, `tool_type` |
   | `alarm_summary` | `alarm_code`, `worst_severity`, `tool_types` |
   | `run_parameter_benchmarks` | `run_id`, `filename`, `source_format`, `tool_type`, `parameter`, `unit` |

   Date columns (`run_uploaded_at`, `event_time`, `uploaded_at`, `time_start`, `time_end`, `first_seen`, `last_seen`)
   should be **Date**. `is_alarm`, `is_warning`, `is_numeric_reading`, `run_is_golden`, `is_golden` and `needs_review`
   are 0/1 integers; `events` is always 1. Full column list: [DATA_SCHEMA.md](DATA_SCHEMA.md).
4. Name the dataset (for example `slp_runs`), then **Save & publish** or **Publish & visualize**.
5. Leave the import mode as **SPICE** (QuickSight's in-memory store). Re-upload the file to refresh it.

### 4. Build an analysis

1. **Analyses**, **New analysis**, pick a dataset. You can add the other datasets from the dataset icon at the top left.
2. **With the one big table (`events_flat`)**, create these calculated fields first (Add, **Calculated field**):

   | Name | Formula |
   |---|---|
   | `alarm_rate_pct` | `sum({is_alarm}) / sum({events}) * 100` |
   | `warning_rate_pct` | `sum({is_warning}) / sum({events}) * 100` |
   | `parse_ok_pct` | `sumIf({events}, {parse_status} = 'ok') / sum({events}) * 100` |

   Then: KPI **Sum of `events`**; KPI `alarm_rate_pct`; bar `tool_id` vs `alarm_rate_pct`; bar `alarm_code` vs Sum of
   `events` with a filter `severity` is not `info`; line `event_time` (day) vs `alarm_rate_pct`; box or bar of
   **Median** `numeric_value` by `parameter`, filtered to `is_numeric_reading` = 1 (units differ per parameter, so
   never put different parameters on one axis); table `run_id`, Sum `events`, `alarm_rate_pct`.
   Do not Sum or Average columns from `runs.csv` across events; that is why `events_flat` carries only run attributes.
   (Calculated-field syntax from memory of the QuickSight docs; verify in the editor.)

   **With the optional pre-aggregated tables**, suggested visuals (numbers match the website and Excel):

   | Visual | Dataset | Fields |
   |---|---|---|
   | KPI: total events | `runs` | Sum of `events` |
   | KPI: median run alarm rate | `runs` | Median of `alarm_rate_pct` |
   | Bar: alarm rate by tool | `tool_summary` | `tool_id` vs `alarm_rate_pct` |
   | Bar: top alarm codes | `alarm_summary` | `alarm_code` vs `events` |
   | Table: run health | `runs` | `run_id`, `events`, `alarm_rate_pct`, `health_score` |
   | Bar: run vs peer | `run_parameter_benchmarks` | `parameter` vs `delta_vs_peer_median_pct`; filter `peer_runs` is greater than 1 |

   Use **Median**, not Average, for `alarm_rate_pct`, `run_median` and `events` (these are skewed).
3. Do **not** drill an ID column such as `run_id` as a number; that is why they are String.

### 5. Publish the dashboard

1. In the analysis, top right, **Publish**, **Publish new dashboard as**, give it a name.
2. Open the published dashboard. In the browser address bar the URL looks like
   `https://<region>.quicksight.aws.amazon.com/sn/dashboards/<DASHBOARD-ID>`.
   **The part after `/dashboards/` is the DASHBOARD ID.** The analysis URL has `/analyses/<id>` and that is a different id.
   Using the analysis id later fails with "We can't open that dashboard".
3. Share it with the viewers or groups who need it (**Share**, **Share dashboard**). See
   [Sharing a dashboard](https://docs.aws.amazon.com/quicksight/latest/user/sharing-a-dashboard.html).

### Optional: load from S3 instead of uploading by hand

```powershell
python scripts/export_bi_data.py --bucket YOUR-EXISTING-BUCKET --sync
```

The sync **refuses** a bucket unless all four S3 Block Public Access settings are on, uploads with SSE-S3, never
creates a bucket, and never reads access keys (it uses your normal AWS CLI/SSO profile). In QuickSight choose
**New dataset**, **S3**, and pick a manifest from `s3://YOUR-BUCKET/smartlogparser/manifests/` (format:
[manifest files](https://docs.aws.amazon.com/quicksight/latest/user/supported-manifest-file-format.html)).
QuickSight also needs permission to read that bucket (Manage QuickSight, Security & permissions). Not tested against real S3.

### PDF export

The website's own BI pages will have an **Export PDF** button (browser print-to-PDF). QuickSight can also export a
dashboard to PDF from its own console: see [Exporting dashboards as PDF](https://docs.aws.amazon.com/quicksight/latest/user/exporting-to-pdf.html).

## Part 2: embedding on the website

Not written yet; it comes with the backend embed endpoint (Step 4). Embedding docs:
[Embedded analytics](https://docs.aws.amazon.com/quicksight/latest/user/embedded-analytics.html).
