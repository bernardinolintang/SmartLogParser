import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { ShieldAlert, AlertTriangle, CheckCircle, Activity, TrendingUp, Loader2, Clock, Zap, FileWarning, Hash } from 'lucide-react';
import { fetchRunAnomalies, type AnomalyResponse, type AnomalyResult } from '@/lib/api';
import type { ParsedEvent } from '@/lib/logParser';

interface AnomalyDetectionProps {
  runId: string | null;
  events?: ParsedEvent[];
  /** Shared fetch from parent — keeps sidebar badge and this tab in sync */
  anomalyData?: AnomalyResponse | null;
  anomalyLoading?: boolean;
  isLocal?: boolean;
}

// ── helpers (timestamp parsing aligned with backend anomaly_service.py) ─────
const _CORRUPT_RE = /^err_|^#n\/a$|^0xff{2,}|0xdead|deadbeef|corrupt|unreadable|\?\?\?|\?\?:\?\?/i;
const _CORRUPT_WAFER_RE = /\?{2,}/;

const _TS_FORMATS = [
  '%Y-%m-%dT%H:%M:%S',
  '%Y-%m-%dT%H:%M:%S.%f',
  '%Y-%m-%d %H:%M:%S',
  '%Y-%m-%d %H:%M:%S.%f',
  '%Y-%m-%dT%H:%M',
  '%Y-%m-%d %H:%M',
];

function _parseTs(ts: string | undefined | null): number | null {
  if (!ts || !ts.trim()) return null;
  const s = ts.trim().replace(/Z$/i, '');
  for (const fmt of _TS_FORMATS) {
    const m = _matchFormat(s, fmt);
    if (m !== null) return m;
  }
  return null;
}

function _matchFormat(s: string, fmt: string): number | null {
  const patterns: Record<string, RegExp> = {
    '%Y-%m-%dT%H:%M:%S': /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/,
    '%Y-%m-%dT%H:%M:%S.%f': /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d+)$/,
    '%Y-%m-%d %H:%M:%S': /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/,
    '%Y-%m-%d %H:%M:%S.%f': /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d+)$/,
    '%Y-%m-%dT%H:%M': /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/,
    '%Y-%m-%d %H:%M': /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/,
  };
  const re = patterns[fmt];
  if (!re) return null;
  const match = s.match(re);
  if (!match) return null;
  const y = +match[1], mo = +match[2] - 1, d = +match[3];
  const h = +match[4], mi = +match[5], sec = +(match[6] ?? 0);
  const t = new Date(y, mo, d, h, mi, sec).getTime();
  return isNaN(t) ? null : t;
}

export function computeLocalAnomalies(events: ParsedEvent[]): AnomalyResponse {
  const Z_THRESHOLD = 2.5;
  const ROLLING_WINDOW = 10;
  const ROLLING_THRESHOLD = 2.0;
  const ALARM_CASCADE_WINDOW_MS = 30_000;   // 30 s
  const ALARM_CASCADE_MIN = 3;
  const TS_GAP_MS = 5 * 60 * 1000;          // 5 min

  // ── Statistical: Z-score + rolling drift (numeric sensor readings only) ──
  const paramReadings: Record<string, Array<{ ts: string; val: number; idx: number }>> = {};
  events.forEach((e, idx) => {
    if (e.event_type !== 'sensor' && e.event_type !== 'info') return;
    const n = parseFloat(e.value);
    if (isNaN(n) || !e.parameter) return;
    if (!paramReadings[e.parameter]) paramReadings[e.parameter] = [];
    paramReadings[e.parameter].push({ ts: e.timestamp, val: n, idx });
  });

  const anomalies: AnomalyResult[] = [];

  for (const [param, readings] of Object.entries(paramReadings)) {
    if (readings.length < 3) continue;
    const vals = readings.map(r => r.val);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);

    for (const { ts, val, idx } of readings) {
      const z = std > 0 ? (val - mean) / std : 0;
      if (Math.abs(z) >= Z_THRESHOLD) {
        anomalies.push({
          parameter: param, timestamp: ts, value: val, mean, std,
          z_score: parseFloat(z.toFixed(3)),
          type: 'z_score',
          severity: Math.abs(z) >= Z_THRESHOLD * 1.5 ? 'alarm' : 'warning',
          description: `${param} reading ${val} is ${Math.abs(z).toFixed(1)}σ from mean ${mean.toFixed(4)}`,
          event_index: idx,
        });
      }
    }

    const rollingBuf: number[] = [];
    for (const { ts, val, idx } of readings) {
      if (rollingBuf.length >= 3) {
        const wMean = rollingBuf.reduce((a, b) => a + b, 0) / rollingBuf.length;
        const wStd = Math.sqrt(rollingBuf.reduce((a, b) => a + (b - wMean) ** 2, 0) / rollingBuf.length);
        const rz = wStd > 0 ? Math.abs(val - wMean) / wStd : 0;
        if (rz >= ROLLING_THRESHOLD && !anomalies.find(a => a.event_index === idx && a.type === 'z_score')) {
          anomalies.push({
            parameter: param, timestamp: ts, value: val,
            mean: parseFloat(wMean.toFixed(4)), std: parseFloat(wStd.toFixed(4)),
            z_score: parseFloat(rz.toFixed(3)),
            type: 'rolling_drift',
            severity: 'warning',
            description: `${param} drift: ${val} deviates ${rz.toFixed(1)}σ from rolling mean ${wMean.toFixed(4)}`,
            event_index: idx,
          });
        }
      }
      if (rollingBuf.length >= ROLLING_WINDOW) rollingBuf.shift();
      rollingBuf.push(val);
    }
  }

  // ── Structural checks (aligned with backend anomaly_service.py) ─────────
  let alarmCascadeCount = 0;
  let tsGapCount = 0;
  let tsReversalCount = 0;
  let corruptCount = 0;
  let missingCount = 0;

  const seenStructural = new Set<string>();
  let prevTs: number | null = null;
  let prevTsStr = '';
  const alarmWindow: Array<{ t: number; idx: number }> = [];

  const appendOnce = (anomaly: AnomalyResult) => {
    const key = `${anomaly.type}|${anomaly.timestamp}`;
    if (seenStructural.has(key)) return;
    seenStructural.add(key);
    anomalies.push(anomaly);
    if (anomaly.type === 'corrupt_field') corruptCount++;
    else if (anomaly.type === 'missing_field') missingCount++;
    else if (anomaly.type === 'alarm_cascade') alarmCascadeCount++;
    else if (anomaly.type === 'timestamp_gap') tsGapCount++;
    else if (anomaly.type === 'timestamp_reversal') tsReversalCount++;
  };

  events.forEach((e, idx) => {
    const tsStr = e.timestamp || '';
    const toolId = e.tool_id || '';
    const value = String(e.value ?? '');
    const curTs = _parseTs(tsStr);
    const eventType = (e.event_type || '').toLowerCase();
    const severityStr = (e.severity || '').toLowerCase();

    if (!tsStr || curTs === null) {
      appendOnce({
        parameter: 'timestamp',
        timestamp: prevTsStr || '',
        value: 0,
        mean: 0, std: 0, z_score: 0,
        type: 'corrupt_field', severity: 'alarm',
        description: `Event #${idx + 1} has null/unreadable timestamp${tsStr ? `: '${tsStr}'` : ''}`,
        event_index: idx,
      });
    }

    if (!toolId) {
      appendOnce({
        parameter: 'tool_id',
        timestamp: tsStr || prevTsStr,
        value: 0,
        mean: 0, std: 0, z_score: 0,
        type: 'missing_field', severity: 'warning',
        description: `Event #${idx + 1} is missing tool_id`,
        event_index: idx,
      });
    }

    if (e.wafer_id && _CORRUPT_WAFER_RE.test(e.wafer_id)) {
      appendOnce({
        parameter: 'wafer_id',
        timestamp: tsStr || prevTsStr,
        value: 0,
        mean: 0, std: 0, z_score: 0,
        type: 'missing_field', severity: 'warning',
        description: `Wafer ID is missing/unknown: '${e.wafer_id}'`,
        event_index: idx,
      });
    }

    if (value && _CORRUPT_RE.test(value)) {
      appendOnce({
        parameter: 'value',
        timestamp: tsStr || prevTsStr,
        value: 0,
        mean: 0, std: 0, z_score: 0,
        type: 'corrupt_field', severity: 'alarm',
        description: `Corrupt/unreadable sensor value: '${value}'`,
        event_index: idx,
      });
    }

    if (curTs !== null) {
      if (prevTs !== null) {
        const gapMs = curTs - prevTs;
        if (gapMs < 0) {
          appendOnce({
            parameter: 'timestamp',
            timestamp: tsStr,
            value: 0,
            mean: 0, std: 0, z_score: 0,
            type: 'timestamp_reversal', severity: 'warning',
            description: `Timestamp reversal: ${tsStr} precedes previous event at ${prevTsStr}`,
            event_index: idx,
          });
        } else if (gapMs >= TS_GAP_MS) {
          appendOnce({
            parameter: 'timestamp',
            timestamp: tsStr,
            value: parseFloat((gapMs / 60_000).toFixed(1)),
            mean: 0, std: 0, z_score: 0,
            type: 'timestamp_gap', severity: 'warning',
            description: `Timestamp gap of ${(gapMs / 60_000).toFixed(1)} min between ${prevTsStr} and ${tsStr}`,
            event_index: idx,
          });
        }
      }
      prevTs = curTs;
      prevTsStr = tsStr;
    } else if (tsStr) {
      prevTsStr = tsStr;
    }

    const isAlarm = eventType === 'alarm' || severityStr === 'alarm' || severityStr === 'critical';
    if (isAlarm && curTs !== null) {
      alarmWindow.push({ t: curTs, idx });
      while (alarmWindow.length > 0 && curTs - alarmWindow[0].t > ALARM_CASCADE_WINDOW_MS) {
        alarmWindow.shift();
      }
      if (alarmWindow.length >= ALARM_CASCADE_MIN) {
        appendOnce({
          parameter: 'alarm_cascade',
          timestamp: tsStr,
          value: alarmWindow.length,
          mean: 0, std: 0, z_score: 0,
          type: 'alarm_cascade', severity: 'alarm',
          description: `Alarm cascade: ${alarmWindow.length} alarms within ${ALARM_CASCADE_WINDOW_MS / 1000}s window`,
          event_index: idx,
        });
      }
    }
  });

  anomalies.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const totalReadings = Object.values(paramReadings).reduce((s, r) => s + r.length, 0);
  return {
    run_id: 'local',
    anomaly_count: anomalies.length,
    z_score_anomalies: anomalies.filter(a => a.type === 'z_score').length,
    drift_anomalies: anomalies.filter(a => a.type === 'rolling_drift').length,
    alarm_cascade_anomalies: alarmCascadeCount,
    timestamp_gap_anomalies: tsGapCount,
    timestamp_reversal_anomalies: tsReversalCount,
    corrupt_field_anomalies: corruptCount,
    missing_field_anomalies: missingCount,
    parameters_with_anomalies: [...new Set(anomalies.map(a => a.parameter))].sort(),
    total_readings_analysed: Math.max(totalReadings, events.length),
    anomalies,
  };
}

export default function AnomalyDetection({
  runId,
  events = [],
  anomalyData,
  anomalyLoading = false,
  isLocal: isLocalProp = false,
}: AnomalyDetectionProps) {
  const [data, setData] = useState<AnomalyResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isLocal, setIsLocal] = useState(false);

  const useParentData = anomalyData !== undefined;

  useEffect(() => {
    if (useParentData) return;
    if (!runId) {
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    setIsLocal(false);
    fetchRunAnomalies(runId)
      .then(result => { setData(result); })
      .catch(() => {
        if (events.length > 0) {
          setData(computeLocalAnomalies(events));
          setIsLocal(true);
        } else {
          setError('Backend unavailable and no events to analyse locally.');
        }
      })
      .finally(() => setLoading(false));
  }, [runId, events, useParentData]);

  const resolvedData = useParentData ? anomalyData : data;
  const resolvedLoading = useParentData ? anomalyLoading : loading;
  const resolvedIsLocal = useParentData ? isLocalProp : isLocal;

  if (!runId) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-muted-foreground gap-3">
        <ShieldAlert className="w-10 h-10 opacity-30" />
        <p className="text-sm">Upload a log file to run anomaly detection.</p>
      </div>
    );
  }

  if (resolvedLoading) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-muted-foreground gap-3">
        <Loader2 className="w-8 h-8 animate-spin" />
        <p className="text-sm">Running Z-score & drift analysis…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center py-20 gap-3">
        <AlertTriangle className="w-8 h-8 text-warning" />
        <p className="text-sm text-muted-foreground">{error}</p>
      </div>
    );
  }

  if (!resolvedData) return null;

  const criticalCount = resolvedData.anomalies.filter(a => a.severity === 'alarm').length;
  const anomalyWarningCount = resolvedData.anomalies.filter(a => a.severity === 'warning').length;

  const cascadeCount  = resolvedData.alarm_cascade_anomalies ?? 0;
  const gapCount      = resolvedData.timestamp_gap_anomalies ?? 0;
  const reversalCount = resolvedData.timestamp_reversal_anomalies ?? 0;
  const corruptCount  = resolvedData.corrupt_field_anomalies ?? 0;
  const missingCount  = resolvedData.missing_field_anomalies ?? 0;
  const hasStructural = cascadeCount + gapCount + reversalCount + corruptCount + missingCount > 0;

  // Build per-parameter summary from the anomaly list
  const paramStats: Record<string, { mean: number; std: number; anomalyCount: number; hasCritical: boolean; hasWarning: boolean }> = {};
  for (const a of resolvedData.anomalies) {
    if (!paramStats[a.parameter]) {
      paramStats[a.parameter] = { mean: a.mean, std: a.std, anomalyCount: 0, hasCritical: false, hasWarning: false };
    }
    paramStats[a.parameter].anomalyCount += 1;
    if (a.severity === 'alarm') paramStats[a.parameter].hasCritical = true;
    if (a.severity === 'warning') paramStats[a.parameter].hasWarning = true;
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">

      {/* Status banner */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className={`rounded-xl p-5 border ${
          criticalCount > 0
            ? 'bg-destructive/10 border-destructive/30'
            : anomalyWarningCount > 0
              ? 'bg-violet-500/10 border-violet-500/30'
              : 'bg-success/10 border-success/30'
        }`}
      >
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex items-start gap-3 flex-1 min-w-0">
            {criticalCount > 0 ? (
              <ShieldAlert className="w-6 h-6 text-destructive flex-shrink-0 mt-0.5" />
            ) : anomalyWarningCount > 0 ? (
              <AlertTriangle className="w-6 h-6 text-violet-400 flex-shrink-0 mt-0.5" />
            ) : (
              <CheckCircle className="w-6 h-6 text-success flex-shrink-0 mt-0.5" />
            )}
            <div className="min-w-0">
              <p className="font-semibold text-foreground">
                {resolvedData.anomaly_count === 0
                  ? 'No statistical anomalies detected'
                  : `${resolvedData.anomaly_count} anomal${resolvedData.anomaly_count === 1 ? 'y' : 'ies'} detected`}
              </p>
              <p className="text-sm text-muted-foreground">
                {criticalCount > 0 && <span className="text-destructive font-medium">{criticalCount} alarm-level</span>}
                {criticalCount > 0 && anomalyWarningCount > 0 && ' · '}
                {anomalyWarningCount > 0 && <span className="text-violet-400 font-medium">{anomalyWarningCount} warning-level</span>}
                {resolvedData.anomaly_count === 0 && `${resolvedData.total_readings_analysed} readings analysed — all within 2.5σ`}
                {resolvedData.anomaly_count > 0 && ` across ${resolvedData.total_readings_analysed} readings`}
              </p>
            </div>
          </div>
          <div className="flex gap-3 text-right text-xs text-muted-foreground flex-wrap flex-shrink-0">
            <div>
              <p className="text-foreground font-semibold text-base">{resolvedData.z_score_anomalies}</p>
              <p>Z-score</p>
            </div>
            <div>
              <p className="text-foreground font-semibold text-base">{resolvedData.drift_anomalies}</p>
              <p>Drift</p>
            </div>
            {cascadeCount > 0 && <div><p className="text-destructive font-semibold text-base">{cascadeCount}</p><p>Cascade</p></div>}
            {gapCount > 0 && <div><p className="text-warning font-semibold text-base">{gapCount}</p><p>TS Gap</p></div>}
            {reversalCount > 0 && <div><p className="text-warning font-semibold text-base">{reversalCount}</p><p>Reversal</p></div>}
            {corruptCount > 0 && <div><p className="text-destructive font-semibold text-base">{corruptCount}</p><p>Corrupt</p></div>}
            {missingCount > 0 && <div><p className="text-warning font-semibold text-base">{missingCount}</p><p>Missing</p></div>}
          </div>
        </div>
      </motion.div>

      {/* Parameter health grid — only affected params */}
      {Object.keys(paramStats).length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-muted-foreground mb-3">Affected Parameters</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {Object.entries(paramStats).map(([param, s], i) => (
              <motion.div
                key={param}
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ delay: i * 0.04 }}
                className={`glass rounded-lg p-3 border ${
                  s.hasCritical ? 'border-destructive/50 bg-destructive/5' :
                  'border-warning/50 bg-warning/5'
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-medium text-foreground truncate">{param}</span>
                  {s.hasCritical
                    ? <ShieldAlert className="w-3.5 h-3.5 text-destructive flex-shrink-0" />
                    : <AlertTriangle className="w-3.5 h-3.5 text-warning flex-shrink-0" />}
                </div>
                <p className="text-lg font-bold font-mono text-foreground">{s.mean.toFixed(2)}</p>
                <p className="text-xs text-muted-foreground">
                  σ={s.std.toFixed(3)} · {s.anomalyCount} flag{s.anomalyCount !== 1 ? 's' : ''}
                </p>
              </motion.div>
            ))}
          </div>
        </div>
      )}

      {/* Methodology note */}
      <div className="flex items-center gap-2 text-xs text-muted-foreground bg-muted/30 rounded-lg px-4 py-2.5">
        <Activity className="w-3.5 h-3.5 flex-shrink-0" />
        <span>
          <span className="font-medium text-foreground">{resolvedIsLocal ? 'Client-side detection' : 'Server-side detection'}</span> —
          Statistical: Z-score (|z|&gt;2.5) + rolling-mean drift (window=10, |z|&gt;2.0).
          {hasStructural && <> Structural: alarm cascades, timestamp gaps/reversals, corrupt &amp; missing fields.</>}
          {resolvedIsLocal && <span className="text-violet-400 ml-1">(Backend offline — using local fallback)</span>}
          {resolvedData.parameters_with_anomalies.length > 0 && (
            <> Flagged: <span className="font-medium text-foreground">{resolvedData.parameters_with_anomalies.join(', ')}</span>.</>
          )}
        </span>
      </div>

      {/* Anomaly details table */}
      {resolvedData.anomalies.length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-muted-foreground mb-3">Anomaly Details</h3>
          <div className="glass rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase">Severity</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase">Type</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase">Parameter</th>
                    <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground uppercase">Value</th>
                    <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground uppercase">Z-Score</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase">Description</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase">Timestamp</th>
                  </tr>
                </thead>
                <tbody>
                  {resolvedData.anomalies.map((a: AnomalyResult, i: number) => (
                    <tr key={i} className={`border-b border-border/50 ${
                      a.severity === 'alarm' ? 'bg-destructive/5' : 'bg-warning/5'
                    }`}>
                      <td className="px-4 py-2.5">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${
                          a.severity === 'alarm'
                            ? 'bg-destructive/20 text-destructive'
                            : 'bg-warning/20 text-warning'
                        }`}>
                          {a.severity === 'alarm'
                            ? <ShieldAlert className="w-3 h-3" />
                            : <AlertTriangle className="w-3 h-3" />}
                          {a.severity}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        {(() => {
                          const typeConfig: Record<string, { label: string; cls: string; icon: React.ReactNode }> = {
                            z_score:             { label: 'Z-Score',    cls: 'bg-primary/10 text-primary',            icon: <Activity className="w-3 h-3" /> },
                            rolling_drift:       { label: 'Drift',      cls: 'bg-secondary/30 text-secondary-foreground', icon: <TrendingUp className="w-3 h-3" /> },
                            alarm_cascade:       { label: 'Cascade',    cls: 'bg-destructive/20 text-destructive',    icon: <Zap className="w-3 h-3" /> },
                            timestamp_gap:       { label: 'TS Gap',     cls: 'bg-warning/20 text-warning',            icon: <Clock className="w-3 h-3" /> },
                            timestamp_reversal:  { label: 'Reversal',   cls: 'bg-warning/20 text-warning',            icon: <Clock className="w-3 h-3" /> },
                            corrupt_field:       { label: 'Corrupt',    cls: 'bg-destructive/20 text-destructive',    icon: <FileWarning className="w-3 h-3" /> },
                            missing_field:       { label: 'Missing',    cls: 'bg-warning/20 text-warning',            icon: <Hash className="w-3 h-3" /> },
                          };
                          const cfg = typeConfig[a.type] ?? { label: a.type, cls: 'bg-muted/30 text-muted-foreground', icon: <Activity className="w-3 h-3" /> };
                          return (
                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${cfg.cls}`}>
                              {cfg.icon}{cfg.label}
                            </span>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-foreground">{a.parameter}</td>
                      <td className={`px-4 py-2.5 text-xs text-right font-mono font-bold ${
                        a.severity === 'alarm' ? 'text-destructive' : 'text-warning'
                      }`}>
                        {a.value}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-right font-mono text-muted-foreground">
                        {a.z_score > 0 ? '+' : ''}{a.z_score.toFixed(2)}σ
                      </td>
                      <td className="px-4 py-2.5 text-xs text-muted-foreground max-w-xs truncate" title={a.description}>
                        {a.description}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-muted-foreground whitespace-nowrap">
                        {a.timestamp}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </motion.div>
  );
}
