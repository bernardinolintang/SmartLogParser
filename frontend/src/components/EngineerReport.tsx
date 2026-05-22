import { useMemo } from 'react';
import { motion } from 'framer-motion';
import { FileText, Copy, Download, Table2, FileJson, Database, BarChart3, ExternalLink } from 'lucide-react';
import type { ParseResult } from '@/lib/logParser';

interface EngineerReportProps {
  result: ParseResult;
  fileName: string;
}

// ── helpers ────────────────────────────────────────────────────────────────

function downloadBlob(content: string, name: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function eventsToCSV(result: ParseResult): string {
  const headers = [
    'timestamp','fab_id','tool_id','chamber_id','recipe_name','recipe_step',
    'event_type','parameter','value','unit','alarm_code','severity','run_id','lot_id','wafer_id','message',
  ];
  const rows = result.events.map(e => headers.map(h => {
    const val = (e as Record<string, unknown>)[h];
    if (val === undefined || val === null) return '';
    const s = String(val);
    return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(','));
  return [headers.join(','), ...rows].join('\n');
}

// ── report text generator ──────────────────────────────────────────────────

function buildReportText(result: ParseResult, fileName: string): string {
  const { events, summary, format } = result;
  const lines: string[] = [];

  lines.push('═══════════════════════════════════════════════');
  lines.push('  SEMICONDUCTOR TOOL LOG REPORT');
  lines.push('═══════════════════════════════════════════════');
  lines.push('');
  lines.push(`Source File    : ${fileName}`);
  lines.push(`Format         : ${format.toUpperCase()}`);
  lines.push(`Total Events   : ${summary.totalEvents}`);
  lines.push(`Equipment      : ${summary.toolIds.join(', ') || summary.equipmentIds?.join(', ') || ''}`);
  lines.push(`Parameters     : ${summary.parameters.join(', ')}`);
  if (summary.timeRange.start) {
    lines.push(`Time Range     : ${summary.timeRange.start} → ${summary.timeRange.end}`);
  }
  lines.push(`Alarms         : ${summary.alarms}`);
  lines.push(`Warnings       : ${summary.warnings}`);
  lines.push('');

  const byEquipment: Record<string, typeof events> = {};
  events.forEach(e => {
    const key = e.tool_id || e.equipment_id || 'UNKNOWN';
    if (!byEquipment[key]) byEquipment[key] = [];
    byEquipment[key].push(e);
  });

  for (const [equipId, eqEvents] of Object.entries(byEquipment)) {
    lines.push('───────────────────────────────────────────────');
    lines.push(`  Tool: ${equipId}`);
    lines.push('───────────────────────────────────────────────');

    const recipe  = eqEvents.find(e => e.recipe_name)?.recipe_name || eqEvents.find(e => e.recipe_id)?.recipe_id;
    const chamber = eqEvents.find(e => e.chamber_id)?.chamber_id;
    const lot     = eqEvents.find(e => e.lot_id)?.lot_id;
    if (chamber) lines.push(`  Chamber : ${chamber}`);
    if (recipe)  lines.push(`  Recipe  : ${recipe}`);
    if (lot)     lines.push(`  Lot     : ${lot}`);
    lines.push('');

    const byStep: Record<string, typeof events> = {};
    eqEvents.forEach(e => {
      const key = e.recipe_step || e.step_id || 'N/A';
      if (!byStep[key]) byStep[key] = [];
      byStep[key].push(e);
    });

    for (const [stepId, stepEvents] of Object.entries(byStep)) {
      if (stepId !== 'N/A') lines.push(`  Step ${stepId}:`);

      const paramStats: Record<string, { values: number[]; unit?: string }> = {};
      stepEvents.forEach(e => {
        const v = parseFloat(e.value);
        if (!isNaN(v)) {
          if (!paramStats[e.parameter]) paramStats[e.parameter] = { values: [], unit: e.unit };
          paramStats[e.parameter].values.push(v);
        }
      });

      for (const [param, stat] of Object.entries(paramStats)) {
        const vals = stat.values;
        const avg  = vals.reduce((a, b) => a + b, 0) / vals.length;
        const unit = stat.unit ? ` ${stat.unit}` : '';
        if (vals.length === 1) {
          lines.push(`    ${param.padEnd(20)} : ${vals[0]}${unit}`);
        } else {
          lines.push(`    ${param.padEnd(20)} : avg=${avg.toFixed(2)}${unit}  min=${Math.min(...vals)}  max=${Math.max(...vals)}  (${vals.length} readings)`);
        }
      }

      const nonNumeric = stepEvents.filter(e => isNaN(parseFloat(e.value)));
      nonNumeric.forEach(e => { lines.push(`    ${e.parameter.padEnd(20)} : ${e.value}`); });

      const alarms   = stepEvents.filter(e => e.severity === 'alarm' || e.severity === 'critical');
      const warnings = stepEvents.filter(e => e.severity === 'warning');
      if (alarms.length > 0) {
        lines.push(`    ⚠ ALARMS (${alarms.length}):`);
        alarms.forEach(a => lines.push(`      [ALARM] ${a.parameter}=${a.value}${a.unit ?? ''} at ${a.timestamp}`));
      }
      if (warnings.length > 0) {
        lines.push(`    ⚡ WARNINGS (${warnings.length}):`);
        warnings.forEach(w => lines.push(`      [WARN] ${w.parameter}=${w.value}${w.unit ?? ''} at ${w.timestamp}`));
      }
      lines.push('');
    }
  }

  lines.push('═══════════════════════════════════════════════');
  lines.push('  END OF REPORT');
  lines.push('═══════════════════════════════════════════════');
  return lines.join('\n');
}

// ── component ─────────────────────────────────────────────────────────────

const EXPORT_TARGETS = [
  {
    id: 'csv',
    label: 'Events CSV',
    sublabel: 'All parsed events as a flat table',
    badge: 'Power BI · Tableau · Excel',
    icon: Table2,
    color: 'text-success',
    bg: 'bg-success/10 border-success/20 hover:bg-success/15',
  },
  {
    id: 'json',
    label: 'Full JSON',
    sublabel: 'Complete parse result with summary',
    badge: 'Splunk · Elasticsearch · APIs',
    icon: FileJson,
    color: 'text-primary',
    bg: 'bg-primary/10 border-primary/20 hover:bg-primary/15',
  },
  {
    id: 'report',
    label: 'Text Report',
    sublabel: 'Human-readable narrative report',
    badge: 'Email · Docs · Tickets',
    icon: FileText,
    color: 'text-info',
    bg: 'bg-info/10 border-info/20 hover:bg-info/15',
  },
  {
    id: 'alarms_csv',
    label: 'Alarms CSV',
    sublabel: 'Only alarm & warning events',
    badge: 'Incident tracking · JIRA',
    icon: Database,
    color: 'text-destructive',
    bg: 'bg-destructive/10 border-destructive/20 hover:bg-destructive/15',
  },
];

export default function EngineerReport({ result, fileName }: EngineerReportProps) {
  const baseName = fileName.replace(/\.\w+$/, '');

  const reportText = useMemo(() => buildReportText(result, fileName), [result, fileName]);

  const handleExport = (id: string) => {
    switch (id) {
      case 'csv':
        downloadBlob(eventsToCSV(result), `${baseName}_events.csv`, 'text/csv');
        break;
      case 'json': {
        const payload = {
          source_file: fileName,
          exported_at: new Date().toISOString(),
          format: result.format,
          summary: result.summary,
          events: result.events,
        };
        downloadBlob(JSON.stringify(payload, null, 2), `${baseName}_events.json`, 'application/json');
        break;
      }
      case 'report':
        downloadBlob(reportText, `${baseName}_report.txt`, 'text/plain');
        break;
      case 'alarms_csv': {
        const alarmResult = {
          ...result,
          events: result.events.filter(e => e.severity === 'alarm' || e.severity === 'critical' || e.severity === 'warning'),
        };
        downloadBlob(eventsToCSV(alarmResult), `${baseName}_alarms.csv`, 'text/csv');
        break;
      }
    }
  };

  return (
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="space-y-6">

      {/* Export targets grid */}
      <div>
        <div className="flex items-center gap-2 mb-3">
          <BarChart3 className="w-4 h-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">Export to Your Tools</h3>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {EXPORT_TARGETS.map(t => (
            <button
              key={t.id}
              onClick={() => handleExport(t.id)}
              className={`group flex items-start gap-3 p-4 rounded-xl border transition-all text-left ${t.bg}`}
            >
              <div className={`p-2 rounded-lg bg-background/40 flex-shrink-0`}>
                <t.icon className={`w-4 h-4 ${t.color}`} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <p className={`text-sm font-semibold ${t.color}`}>{t.label}</p>
                  <Download className="w-3.5 h-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
                </div>
                <p className="text-xs text-muted-foreground mt-0.5">{t.sublabel}</p>
                <p className="text-[10px] text-muted-foreground/60 mt-1 font-medium">{t.badge}</p>
              </div>
            </button>
          ))}
        </div>

        {/* Integration tips */}
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-2 text-[10px]">
          {[
            { tool: 'Power BI', tip: 'Get Data → Text/CSV → select the Events CSV file', icon: '📊' },
            { tool: 'Tableau', tip: 'Connect to Data → Text File → select the Events CSV file', icon: '📈' },
            { tool: 'Splunk', tip: 'Add Data → Upload → select the JSON file, set sourcetype=json', icon: '🔍' },
          ].map(item => (
            <div key={item.tool} className="flex items-start gap-2 bg-secondary/20 rounded-lg px-3 py-2">
              <span className="text-sm flex-shrink-0">{item.icon}</span>
              <div>
                <p className="font-semibold text-foreground">{item.tool}</p>
                <p className="text-muted-foreground mt-0.5 leading-relaxed">{item.tip}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Report preview */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">Report Preview</h3>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => navigator.clipboard.writeText(reportText)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary hover:bg-secondary/80 text-xs text-secondary-foreground transition-colors"
            >
              <Copy className="w-3.5 h-3.5" /> Copy
            </button>
            <button
              onClick={() => handleExport('report')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-xs text-primary-foreground transition-colors"
            >
              <Download className="w-3.5 h-3.5" /> Download .txt
            </button>
          </div>
        </div>
        <div className="glass rounded-xl overflow-hidden">
          <pre className="p-5 text-xs font-mono text-foreground leading-relaxed overflow-x-auto whitespace-pre max-h-[500px] overflow-y-auto">
            {reportText}
          </pre>
        </div>
      </div>

      {/* Quick stats footer */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
        {[
          { label: 'Total events', value: result.summary.totalEvents.toLocaleString() },
          { label: 'Parameters', value: result.summary.parameters.length },
          { label: 'Alarms', value: result.summary.alarms, cls: result.summary.alarms > 0 ? 'text-destructive' : '' },
          { label: 'Warnings', value: result.summary.warnings, cls: result.summary.warnings > 0 ? 'text-warning' : '' },
        ].map(s => (
          <div key={s.label} className="glass rounded-lg px-3 py-2">
            <p className={`text-lg font-bold font-mono ${s.cls ?? 'text-foreground'}`}>{s.value}</p>
            <p className="text-[9px] text-muted-foreground mt-0.5 uppercase tracking-wide">{s.label}</p>
          </div>
        ))}
      </div>
    </motion.div>
  );
}
