"""Business Intelligence module for SmartLogParser.

Everything here is derived from ONE validated analytics model
(`app.bi.model.AnalyticsModel`). The REST API, the Excel workbook, the CSV
exports and the QuickSight S3 export all read from it, so their numbers cannot
drift apart.

This package is deliberately separate from `app.routes.bi` (the older
/api/bi/* feed for Grafana/Tableau/Power BI), which it does not modify.
"""
