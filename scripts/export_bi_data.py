#!/usr/bin/env python
"""
Export the validated analytics tables for Amazon QuickSight (and any CSV consumer).

  python scripts/export_bi_data.py                       # write ./bi_exports/ (local only, nothing uploaded)
  python scripts/export_bi_data.py --bucket my-bucket    # also bake the bucket into the manifests
  python scripts/export_bi_data.py --sync --bucket my-bucket   # upload to an EXISTING private bucket

Reads whatever DATABASE_URL points at (the root .env, as the app does); SQLite by default.
Never creates AWS resources. Upload happens only with --sync. Credentials come from boto3's default
provider chain (env vars, AWS_PROFILE / SSO profile, IAM role); this script never reads or prints keys.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.bi import exports as E  # noqa: E402
from app.bi import model as M  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=str(ROOT / "bi_exports"), help="output directory (default: ./bi_exports)")
    ap.add_argument("--bucket", default=os.getenv("BI_S3_BUCKET", ""), help="S3 bucket name (env BI_S3_BUCKET)")
    ap.add_argument("--prefix", default=os.getenv("BI_S3_PREFIX", E.DEFAULT_PREFIX), help="S3 key prefix (env BI_S3_PREFIX)")
    ap.add_argument("--sync", action="store_true", help="upload the files to S3 after exporting (explicit opt-in)")
    ap.add_argument("--schema-doc", default=None, help="also write the schema markdown to this path")
    a = ap.parse_args(argv)

    try:
        model = M.load_model(force=True)
    except M.DataValidationError as e:
        print(f"MODEL BLOCKED: {e}", file=sys.stderr)
        return 2
    print(f"Loaded {len(model.runs):,} runs and {len(model.events):,} events from the {model.source['database']} database")
    try:
        res = E.write_exports(model, Path(a.out), bucket=a.bucket, prefix=a.prefix)
    except E.ExportValidationError as e:
        print(f"EXPORT BLOCKED: {e}", file=sys.stderr)
        return 2
    print(f"Validation: {sum(c['passed'] for c in res.metadata['validation'])}/{len(res.metadata['validation'])} checks passed")
    for f in res.files:
        print(f"  {f['file']:<28} {f['rows']:>7,} rows  {f['bytes']:>10,} bytes  sha256 {f['sha256'][:12]}")
    xlsx = E.write_data_workbook(model, Path(a.out) / "slp_bi_data.xlsx")
    print(f"  {xlsx.name:<28} {xlsx.stat().st_size:>25,} bytes  (all tables, events_flat first sheet)")
    print(f"Wrote {a.out}")
    if a.schema_doc:
        Path(a.schema_doc).write_text(E.schema_markdown(model), encoding="utf-8")
        print(f"Wrote schema doc {a.schema_doc}")
    if a.sync:
        try:
            uris = E.sync_to_s3(Path(a.out), a.bucket, a.prefix)
        except E.SyncError as e:
            print(f"SYNC FAILED: {e}", file=sys.stderr)
            return 3
        print(f"Uploaded {len(uris)} objects.")
    elif a.bucket:
        print("Not uploaded (add --sync to upload).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
