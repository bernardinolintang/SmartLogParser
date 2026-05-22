// Log parsing engine - detects format and parses semiconductor tool logs
import { CMP_WAFER_PARQUET_B64 } from './parquetSample';

export type LogFormat = 'json' | 'xml' | 'csv' | 'syslog' | 'text' | 'hex' | 'keyvalue' | 'kv' | 'parquet' | 'binary';

export interface ParsedEvent {
  timestamp: string;
  fab_id: string;
  tool_id: string;
  chamber_id: string;
  recipe_name: string;
  recipe_step: string;
  event_type: 'sensor' | 'alarm' | 'warning' | 'step_start' | 'step_end' | 'process_start' | 'process_end' | 'info';
  parameter: string;
  value: string;
  unit?: string;
  alarm_code?: string;
  run_id: string;
  lot_id?: string;
  wafer_id?: string;
  severity?: 'info' | 'warning' | 'alarm' | 'critical';
  message?: string;
  parse_status?: 'ok' | 'llm' | 'partial' | 'failed' | 'low_confidence' | 'complete' | string;
  // Keep legacy compat
  equipment_id: string;
  step_id?: string;
  recipe_id?: string;
}

export interface ParseResult {
  run_id?: string;
  format: LogFormat;
  events: ParsedEvent[];
  rawContent: string;
  summary: {
    totalEvents: number;
    /** @deprecated use toolIds — kept for client-side fallback compatibility */
    equipmentIds?: string[];
    parameters: string[];
    timeRange: { start: string; end: string };
    alarms: number;
    warnings: number;
    fabIds: string[];
    toolIds: string[];
    chamberIds: string[];
    recipeNames: string[];
    runIds: string[];
    // Backend-only summary fields
    stability_score?: number;
    process_success?: boolean;
    cadence?: { medianIntervalMs: number | null; type: string };
    top_alarm?: string | null;
  };
  rawPreview: string;
  // Fields populated by the backend (not present in client-side fallback)
  total_events?: number;
  alarm_count?: number;
  warning_count?: number;
  duplicates_dropped?: number;
  failed_event_count?: number;
  llm_enriched_count?: number;
}

// Normalize parameter names across vendors
const PARAM_MAP: Record<string, string> = {
  'temp': 'temperature', 'Temp': 'temperature', 'Temperature': 'temperature', 'temp_c': 'temperature', 'TEMP': 'temperature',
  'press': 'pressure', 'Press': 'pressure', 'Pressure': 'pressure', 'PRESSURE': 'pressure',
  'rf_power': 'rf_power', 'RF_Power': 'rf_power', 'RFPower': 'rf_power', 'RF Power': 'rf_power',
  'gas_flow': 'gas_flow', 'GasFlow': 'gas_flow', 'Gas_Flow': 'gas_flow',
  'power': 'power', 'Power': 'power', 'laser_power': 'laser_power',
};

function normalizeParam(name: string): string {
  return PARAM_MAP[name] || name.toLowerCase().replace(/\s+/g, '_');
}

// Format detection
export function detectFormat(content: string): LogFormat {
  const trimmed = content.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
  if (trimmed.startsWith('<?xml') || trimmed.startsWith('<')) {
    if (trimmed.includes('</') || trimmed.includes('/>')) return 'xml';
  }
  if (/^[0-9A-Fa-f]{2}(\s[0-9A-Fa-f]{2})+/.test(trimmed)) return 'hex';
  const lines = trimmed.split('\n');
  if (lines[0] && lines[0].split(',').length >= 3 && lines.length > 1) return 'csv';
  if (/^\w{3}\s+\d{2}\s+\d{2}:\d{2}:\d{2}/.test(trimmed)) return 'syslog';
  if (/\w+=\S+/.test(trimmed) && trimmed.split('\n').every(l => !l.trim() || l.includes('='))) return 'keyvalue';
  return 'text';
}

const SEVERITY_NORMALIZE: Record<string, ParsedEvent['severity']> = {
  alarm: 'alarm', ALARM: 'alarm',
  critical: 'critical', CRITICAL: 'critical',
  warning: 'warning', WARNING: 'warning',
  info: 'info', INFO: 'info',
};

const EVENT_TYPE_NORMALIZE: Record<string, ParsedEvent['event_type']> = {
  alarm: 'alarm', ALARM: 'alarm',
  warning: 'warning', WARNING: 'warning',
  sensor: 'sensor', SENSOR: 'sensor',
  PARAMETER_READING: 'sensor', parameter_reading: 'sensor',
  step_start: 'step_start', STEP_START: 'step_start',
  step_end: 'step_end', STEP_END: 'step_end',
  process_start: 'process_start', PROCESS_START: 'process_start',
  process_end: 'process_end', PROCESS_END: 'process_end',
  info: 'info', INFO: 'info',
};

function normalizeSeverity(raw?: string): ParsedEvent['severity'] {
  if (!raw) return 'info';
  return SEVERITY_NORMALIZE[raw] ?? 'info';
}

function normalizeEventType(raw?: string): ParsedEvent['event_type'] {
  if (!raw) return 'sensor';
  return EVENT_TYPE_NORMALIZE[raw] ?? 'sensor';
}

function makeEvent(partial: Partial<ParsedEvent>): ParsedEvent {
  const toolId = partial.tool_id || partial.equipment_id || '';
  const rawSeverity = partial.severity as string | undefined;
  const rawEventType = partial.event_type as string | undefined;
  const sev = normalizeSeverity(rawSeverity);
  const evType = normalizeEventType(rawEventType);
  return {
    timestamp: partial.timestamp || new Date().toISOString(),
    fab_id: partial.fab_id || '',
    tool_id: toolId,
    chamber_id: partial.chamber_id || '',
    recipe_name: partial.recipe_name || partial.recipe_id || '',
    recipe_step: partial.recipe_step || partial.step_id || '',
    event_type: evType,
    parameter: partial.parameter || '',
    value: partial.value || '',
    unit: partial.unit,
    alarm_code: partial.alarm_code,
    run_id: partial.run_id || `RUN_${Date.now().toString(36).slice(-6).toUpperCase()}`,
    lot_id: partial.lot_id,
    wafer_id: partial.wafer_id,
    severity: sev,
    equipment_id: toolId,
    step_id: partial.recipe_step || partial.step_id || '',
    recipe_id: partial.recipe_name || partial.recipe_id || '',
  };
}

const _JSON_META_KEYS = new Set([
  'EquipmentID', 'equipment_id', 'RecipeID', 'LotID', 'Timestamp', 'timestamp',
  'ToolID', 'tool_id', 'FabID', 'fab_id', 'ChamberID', 'chamber_id', 'RunID', 'run_id',
  'event_type', 'severity', 'alarm_code', 'message', 'unit', 'parameter', 'value',
  'recipe_name', 'recipe_step', 'step_id', 'wafer_id', 'lot_id',
]);

function _isFlatEventObject(row: Record<string, unknown>): boolean {
  return (
    row.event_type !== undefined ||
    row.parameter !== undefined ||
    row.alarm_code !== undefined
  );
}

function parseJSON(content: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  try {
    const data: unknown = JSON.parse(content);
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const toolId = String(row.EquipmentID || row.equipment_id || row.ToolID || row.tool_id || '');
      const recipeId = String(row.RecipeID || row.recipe_id || row.RecipeName || row.recipe_name || '');
      const lotId = row.LotID || row.lot_id ? String(row.LotID || row.lot_id) : undefined;
      const fabId = String(row.FabID || row.fab_id || '');
      const chamberId = String(row.ChamberID || row.chamber_id || '');
      const runId = String(row.RunID || row.run_id || `RUN_${toolId.slice(-2)}_001`);

      if (row.ProcessSteps || row.steps) {
        // Structured log with nested steps
        const steps = Array.isArray(row.ProcessSteps) ? row.ProcessSteps : (Array.isArray(row.steps) ? row.steps : []);
        for (const step of steps) {
          if (!step || typeof step !== 'object') continue;
          const stepRow = step as Record<string, unknown>;
          const stepId = stepRow.StepID || stepRow.step_id || stepRow.id;
          const stepName = String(stepRow.StepName || stepRow.step_name || stepId || '');
          const paramsRaw = stepRow.Parameters || stepRow.parameters || stepRow.params || {};
          const params = (paramsRaw && typeof paramsRaw === 'object') ? paramsRaw as Record<string, unknown> : {};
          for (const [key, val] of Object.entries(params)) {
            const v = val as unknown;
            const vObj = (v && typeof v === 'object') ? v as Record<string, unknown> : null;
            events.push(makeEvent({
              timestamp: String(stepRow.Timestamp || stepRow.timestamp || row.Timestamp || new Date().toISOString()),
              fab_id: fabId,
              tool_id: toolId,
              chamber_id: chamberId,
              recipe_name: recipeId,
              recipe_step: stepName,
              event_type: 'sensor',
              parameter: normalizeParam(key),
              value: vObj ? String(vObj.value ?? String(v)) : String(v),
              unit: vObj?.unit ? String(vObj.unit) : undefined,
              run_id: runId,
              lot_id: lotId,
              severity: 'info',
            }));
          }
        }
      } else if (_isFlatEventObject(row)) {
        // Flat event object (one row = one event, like plasma_etch_01.json array items)
        const param = row.parameter ? normalizeParam(String(row.parameter)) : '';
        const value = row.value !== null && row.value !== undefined ? String(row.value) : '';
        // Only emit a real event if it has a parameter+value OR an event_type that matters
        if (param || row.event_type) {
          events.push(makeEvent({
            timestamp: String(row.timestamp || row.Timestamp || new Date().toISOString()),
            fab_id: fabId,
            tool_id: toolId,
            chamber_id: chamberId,
            recipe_name: recipeId,
            recipe_step: String(row.recipe_step || row.step_id || ''),
            event_type: String(row.event_type || 'sensor') as ParsedEvent['event_type'],
            parameter: param,
            value,
            unit: row.unit ? String(row.unit) : undefined,
            alarm_code: row.alarm_code ? String(row.alarm_code) : undefined,
            run_id: runId,
            lot_id: lotId,
            wafer_id: row.wafer_id ? String(row.wafer_id) : undefined,
            severity: String(row.severity || 'info') as ParsedEvent['severity'],
            message: row.message ? String(row.message) : undefined,
          }));
        }
      } else {
        // Generic object — one event per non-meta key
        for (const [key, val] of Object.entries(row)) {
          if (_JSON_META_KEYS.has(key)) continue;
          events.push(makeEvent({
            timestamp: String(row.Timestamp || row.timestamp || new Date().toISOString()),
            fab_id: fabId,
            tool_id: toolId,
            chamber_id: chamberId,
            recipe_name: recipeId,
            parameter: normalizeParam(key),
            value: String(val),
            run_id: runId,
            lot_id: lotId,
            severity: 'info',
          }));
        }
      }
    }
  } catch { /* invalid json */ }
  return events;
}

// Normalize CSV header names to canonical snake_case field names
function _normalizeCsvHeader(h: string): string {
  const lower = h.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const aliases: Record<string, string> = {
    toolid: 'tool_id', equipmentid: 'equipment_id', equipment: 'tool_id',
    chamberid: 'chamber_id', fabid: 'fab_id',
    recipeid: 'recipe_id', recipename: 'recipe_name', recipe: 'recipe_name',
    stepid: 'step_id', step: 'recipe_step', recipestep: 'recipe_step',
    alarmid: 'alarm_id', alarmcode: 'alarm_code', anomalyflag: 'anomaly_flag',
    time: 'timestamp', ts: 'timestamp',
    param: 'parameter', reading: 'value',
    desc: 'message', description: 'message', status: 'alarm_status',
  };
  return aliases[lower] || lower;
}

function parseCSV(content: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const lines = content.trim().split('\n');
  if (lines.length < 2) return events;
  const headers = lines[0].split(',').map(_normalizeCsvHeader);
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].split(',').map(v => v.trim());
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => { row[h] = vals[idx] || ''; });

    // Infer severity from alarm_code / event_type / anomaly_flag if no explicit severity column
    const rawSev  = row['severity'] || '';
    const inferred = rawSev || (row['alarm_code'] && !['', 'None', 'EVT'].some(p => row['alarm_code'].startsWith(p)) ? 'alarm' : 'info');
    events.push(makeEvent({
      timestamp: row['timestamp'] || row['time'] || new Date().toISOString(),
      fab_id: row['fab_id'] || '',
      tool_id: row['tool_id'] || row['equipment_id'] || '',
      chamber_id: row['chamber_id'] || '',
      recipe_name: row['recipe_name'] || row['recipe_id'] || '',
      recipe_step: row['recipe_step'] || row['step_id'] || '',
      event_type: (row['event_type'] as ParsedEvent['event_type']) || 'sensor',
      parameter: normalizeParam(row['parameter'] || row['param'] || 'value'),
      value: row['value'] || row['reading'] || row['message'] || '',
      unit: row['unit'],
      run_id: row['run_id'] || `RUN_CSV_${i}`,
      lot_id: row['lot_id'],
      wafer_id: row['wafer_id'],
      alarm_code: row['alarm_code'] && row['alarm_code'] !== 'None' ? row['alarm_code'] : undefined,
      severity: inferred as ParsedEvent['severity'],
      message: row['message'] || undefined,
    }));
  }
  return events;
}

function parseXML(content: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(content, 'text/xml');
  const steps = doc.querySelectorAll('Step');
  const root = doc.documentElement;
  const toolId = root.getAttribute('EquipmentID') || root.querySelector('EquipmentID')?.textContent || '';
  const recipeId = root.getAttribute('RecipeID') || root.querySelector('RecipeID')?.textContent || '';
  const chamberId = root.getAttribute('ChamberID') || '';

  if (steps.length > 0) {
    steps.forEach(step => {
      const stepId = step.getAttribute('id') || step.getAttribute('StepID') || '';
      const params = step.querySelectorAll('Param, Parameter');
      params.forEach(param => {
        const name = param.getAttribute('name') || param.getAttribute('Name') || 'unknown';
        const value = param.textContent || param.getAttribute('value') || '';
        events.push(makeEvent({
          timestamp: step.getAttribute('timestamp') || new Date().toISOString(),
          tool_id: toolId,
          chamber_id: chamberId,
          recipe_name: recipeId,
          recipe_step: stepId,
          parameter: normalizeParam(name),
          value: value.trim(),
          severity: 'info',
        }));
      });
    });
  }
  return events;
}

// Keys that carry hierarchy metadata in syslog messages — not parameter readings
const _SYSLOG_META_KEYS = new Set([
  'tool_id', 'chamber_id', 'fab_id', 'recipe', 'recipe_name', 'step',
  'recipe_step', 'event', 'event_type', 'severity', 'msg', 'message',
  'alarm_code', 'run_id', 'lot_id', 'wafer_id', 'unit', 'parameter', 'value',
]);

function parseSyslog(content: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const lines = content.trim().split('\n');
  for (const line of lines) {
    const match = line.match(/^(\w{3}\s+\d{2}\s+[\d:]+)\s+(\S+)\s+(\S+)\s+(.*)/);
    if (!match) continue;
    const [, timestamp, hostname, category, rest] = match;

    // Parse all key=value pairs in the message (quoted or unquoted)
    const kvMap: Record<string, string> = {};
    for (const m of rest.matchAll(/(\w+)=("([^"]*)"|\S+)/g)) {
      kvMap[m[1].toLowerCase()] = m[3] !== undefined ? m[3] : m[2];
    }

    // Extract hierarchy metadata from KV pairs, fall back to hostname for tool_id
    const toolId   = kvMap['tool_id'] || hostname;
    const fabId    = kvMap['fab_id'] || '';
    const chamberId = kvMap['chamber_id'] || '';
    const recipeName = kvMap['recipe'] || kvMap['recipe_name'] || '';
    const recipeStep = kvMap['step'] || kvMap['recipe_step'] || '';
    const alarmCode = kvMap['alarm_code'] && kvMap['alarm_code'] !== 'None' ? kvMap['alarm_code'] : undefined;
    const msgText  = kvMap['msg'] || kvMap['message'] || '';

    const catBase  = category.replace(/\[.*?\]:?$/, '').toUpperCase();
    const isAlarm  = catBase === 'ALARM'   || kvMap['severity']?.toUpperCase() === 'ALARM'   || kvMap['severity']?.toUpperCase() === 'CRITICAL';
    const isWarn   = catBase === 'WARNING' || kvMap['severity']?.toUpperCase() === 'WARNING';
    const severity: ParsedEvent['severity']    = isAlarm ? 'alarm' : isWarn ? 'warning' : 'info';
    const eventType: ParsedEvent['event_type'] = isAlarm ? 'alarm' : isWarn ? 'warning' : 'sensor';

    // If explicit parameter= + value= present, emit exactly one event
    if (kvMap['parameter'] && kvMap['value'] !== undefined) {
      const unitMatch = kvMap['value'].match(/^([\d.]+)([A-Za-z]+)$/);
      events.push(makeEvent({
        timestamp: `2026-${timestamp}`,
        tool_id: toolId, fab_id: fabId, chamber_id: chamberId,
        recipe_name: recipeName, recipe_step: recipeStep,
        event_type: normalizeEventType(kvMap['event'] || catBase) ,
        parameter: normalizeParam(kvMap['parameter']),
        value: unitMatch ? unitMatch[1] : kvMap['value'],
        unit: kvMap['unit'] || (unitMatch ? unitMatch[2] : undefined),
        alarm_code: alarmCode, severity, message: msgText || undefined,
      }));
      continue;
    }

    // Emit one event per non-meta KV pair (inline sensors like rf_power=480W)
    const paramPairs = Object.entries(kvMap).filter(([k]) => !_SYSLOG_META_KEYS.has(k));
    if (paramPairs.length > 0) {
      for (const [key, val] of paramPairs) {
        const unitMatch = val.match(/^([\d.]+)([A-Za-z]+)$/);
        events.push(makeEvent({
          timestamp: `2026-${timestamp}`,
          tool_id: toolId, fab_id: fabId, chamber_id: chamberId,
          recipe_name: recipeName, recipe_step: recipeStep,
          event_type: eventType,
          parameter: normalizeParam(key),
          value: unitMatch ? unitMatch[1] : val,
          unit: unitMatch ? unitMatch[2] : undefined,
          alarm_code: isAlarm ? (alarmCode || `ALM_${key.toUpperCase()}`) : undefined,
          severity,
        }));
      }
    } else {
      // Non-sensor event (STEP_START, PROCESS, etc.) — emit a single info event
      events.push(makeEvent({
        timestamp: `2026-${timestamp}`,
        tool_id: toolId, fab_id: fabId, chamber_id: chamberId,
        recipe_name: recipeName, recipe_step: recipeStep,
        event_type: normalizeEventType(kvMap['event'] || catBase),
        parameter: 'event',
        value: msgText || rest,
        alarm_code: alarmCode, severity,
        message: msgText || rest,
      }));
    }
  }
  return events;
}

function parseHex(content: string): ParsedEvent[] {
  // Extract hierarchy metadata from leading comment lines (# KEY: VALUE | ...)
  let toolId = '', chamberId = '', recipeName = '', fabId = '';
  for (const line of content.split('\n')) {
    if (!line.trim().startsWith('#')) continue;
    const toolM    = line.match(/\bTOOL\s*:\s*([A-Z0-9_-]+)/i);
    const chamberM = line.match(/\bCHAMBER\s*:\s*([A-Z0-9_-]+)/i);
    const recipeM  = line.match(/\bRECIPE\s*:\s*([A-Z0-9_-]+)/i);
    const fabM     = line.match(/\bFAB\s*:\s*([A-Z0-9_-]+)/i);
    if (toolM)    toolId     = toolM[1];
    if (chamberM) chamberId  = chamberM[1];
    if (recipeM)  recipeName = recipeM[1];
    if (fabM)     fabId      = fabM[1];
  }

  // Strip comment lines, then decode hex bytes to printable ASCII
  const dataLines = content.split('\n').filter(l => !l.trim().startsWith('#'));
  const hexBytes  = dataLines.join(' ').trim().split(/\s+/);
  const ascii = hexBytes.map(b => {
    const code = parseInt(b, 16);
    return code >= 32 && code < 127 ? String.fromCharCode(code) : '.';
  }).join('');

  const inferredTool = toolId || ascii.match(/[A-Z_]+\d+/)?.[0] || '';
  return [makeEvent({
    tool_id: inferredTool, fab_id: fabId, chamber_id: chamberId,
    recipe_name: recipeName,
    parameter: 'binary_payload',
    value: ascii,
    event_type: 'info',
  })];
}

const _KV_META_KEYS = new Set([
  'timestamp', 'equipment_id', 'tool_id', 'fab_id', 'chamber_id', 'run_id',
  'recipe_name', 'recipe_step', 'event_type', 'severity', 'alarm_code',
  'message', 'unit', 'lot_id', 'wafer_id', 'parameter', 'value',
]);

function parseKeyValue(content: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const lines = content.trim().split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const pairs: Record<string, string> = {};
    const matches = line.matchAll(/(\w+)=("([^"]*)"|\S+)/g);
    for (const m of matches) {
      pairs[m[1]] = m[3] !== undefined ? m[3] : m[2];
    }
    if (Object.keys(pairs).length === 0) continue;

    const timestamp = pairs['timestamp'] || new Date().toISOString();
    const toolId = pairs['tool_id'] || pairs['equipment_id'] || '';
    const chamberId = pairs['chamber_id'] || '';
    const fabId = pairs['fab_id'] || '';
    const runId = pairs['run_id'] || '';
    const recipeName = pairs['recipe_name'] || '';
    const recipeStep = pairs['recipe_step'] || '';
    const eventType = pairs['event_type'] || 'sensor';
    const severity = pairs['severity'] || 'info';
    const alarmCode = pairs['alarm_code'] && pairs['alarm_code'] !== 'None' ? pairs['alarm_code'] : undefined;
    const explicitParam = pairs['parameter'];
    const explicitValue = pairs['value'];
    const unit = pairs['unit'];
    const lotId = pairs['lot_id'];
    const waferId = pairs['wafer_id'];

    if (explicitParam) {
      // Structured KV: parameter= and value= are explicit keys
      events.push(makeEvent({
        timestamp, tool_id: toolId, fab_id: fabId, chamber_id: chamberId,
        run_id: runId, recipe_name: recipeName, recipe_step: recipeStep,
        event_type: eventType as ParsedEvent['event_type'],
        parameter: normalizeParam(explicitParam),
        value: explicitValue || '',
        unit, alarm_code: alarmCode, lot_id: lotId, wafer_id: waferId,
        severity: severity as ParsedEvent['severity'],
      }));
    } else {
      // Implicit KV: non-meta keys are parameter=value pairs
      for (const [key, val] of Object.entries(pairs)) {
        if (_KV_META_KEYS.has(key)) continue;
        events.push(makeEvent({
          timestamp, tool_id: toolId, fab_id: fabId, chamber_id: chamberId,
          run_id: runId, recipe_name: recipeName, recipe_step: recipeStep,
          event_type: eventType as ParsedEvent['event_type'],
          parameter: normalizeParam(key),
          value: val,
          unit, alarm_code: alarmCode, lot_id: lotId, wafer_id: waferId,
          severity: severity as ParsedEvent['severity'],
        }));
      }
    }
  }
  return events;
}

function parseText(content: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const lines = content.trim().split('\n');

  // Extract hierarchy metadata from header lines before event data
  // Handles: "TOOL: X", "# TOOL: X", "SECS/GEM MESSAGE LOG — TOOL: X", "CHAMBER: Y", etc.
  let toolId = '', chamberId = '', recipeName = '', fabId = '';
  for (const line of lines) {
    const toolM    = line.match(/\bTOOL\s*:\s*([A-Z0-9_-]+)/i);
    const chamberM = line.match(/\bCHAMBER\s*:\s*([A-Z0-9_-]+)/i);
    const recipeM  = line.match(/\bRECIPE\s*:\s*([A-Z0-9_-]+)/i);
    const fabM     = line.match(/\bFAB\s*:\s*([A-Z0-9_-]+)/i);
    if (toolM)    toolId     = toolId     || toolM[1];
    if (chamberM) chamberId  = chamberId  || chamberM[1];
    if (recipeM)  recipeName = recipeName || recipeM[1];
    if (fabM)     fabId      = fabId      || fabM[1];
  }

  for (const line of lines) {
    if (!line.trim() || line.match(/^[=\-]{3,}/) || line.match(/^#/)) continue;

    // SECS/GEM style: [2024-07-15T06:00:20] S6F11 ... PARAM=value [extras]
    const secsMatch = line.match(/^\[([^\]]+)\].*?([A-Z_]\w+)=([\d.]+)\b/);
    if (secsMatch) {
      const [, ts, param, val] = secsMatch;
      const isAnomaly = line.includes('[!ANOMALY:ALARM]') || line.includes('Alarm:');
      const isDrift   = line.includes('DRIFT') || line.includes('WARNING');
      events.push(makeEvent({
        timestamp: ts,
        tool_id: toolId, fab_id: fabId, chamber_id: chamberId, recipe_name: recipeName,
        event_type: isAnomaly ? 'alarm' : 'sensor',
        parameter: normalizeParam(param),
        value: val,
        severity: isAnomaly ? 'alarm' : isDrift ? 'warning' : 'info',
        message: line.replace(/^\[[^\]]+\]\s*/, '').slice(0, 120),
      }));
      continue;
    }

    // Generic "param: value unit" pattern
    const paramMatch = line.match(/([\w\s]+?):\s*([\d.]+)\s*([A-Za-z]+)?/);
    if (paramMatch) {
      events.push(makeEvent({
        tool_id: toolId, fab_id: fabId, chamber_id: chamberId, recipe_name: recipeName,
        parameter: normalizeParam(paramMatch[1].trim()),
        value: paramMatch[2],
        unit: paramMatch[3],
      }));
      continue;
    }

    // "param set to value unit" pattern
    const setMatch = line.match(/([\w\s]+?)\s+set to\s+([\d.]+)\s*([A-Za-z]+)?/i);
    if (setMatch) {
      events.push(makeEvent({
        tool_id: toolId, fab_id: fabId, chamber_id: chamberId, recipe_name: recipeName,
        parameter: normalizeParam(setMatch[1].trim()),
        value: setMatch[2],
        unit: setMatch[3],
      }));
    }
  }
  return events;
}

export function parseLog(content: string): ParseResult {
  const format = detectFormat(content);
  let events: ParsedEvent[] = [];

  switch (format) {
    case 'json': events = parseJSON(content); break;
    case 'csv': events = parseCSV(content); break;
    case 'xml': events = parseXML(content); break;
    case 'syslog': events = parseSyslog(content); break;
    case 'hex': events = parseHex(content); break;
    case 'keyvalue': events = parseKeyValue(content); break;
    case 'text': events = parseText(content); break;
  }

  const equipmentIds = [...new Set(events.map(e => e.equipment_id))];
  const parameters = [...new Set(events.map(e => e.parameter))];
  const timestamps = events.map(e => e.timestamp).filter(Boolean).sort();
  // Use the first event's run_id as the result-level run_id so AnomalyDetection can trigger
  const run_id = events[0]?.run_id;

  return {
    run_id,
    format,
    events,
    rawContent: content,
    summary: {
      totalEvents: events.length,
      equipmentIds,
      parameters,
      timeRange: {
        start: timestamps[0] || '',
        end: timestamps[timestamps.length - 1] || '',
      },
      alarms: events.filter(e => e.severity === 'alarm' || e.severity === 'critical').length,
      warnings: events.filter(e => e.severity === 'warning').length,
      fabIds: [...new Set(events.map(e => e.fab_id))],
      toolIds: [...new Set(events.map(e => e.tool_id))],
      chamberIds: [...new Set(events.map(e => e.chamber_id))],
      recipeNames: [...new Set(events.map(e => e.recipe_name).filter(Boolean))],
      runIds: [...new Set(events.map(e => e.run_id))],
    },
    rawPreview: content.slice(0, 500),
  };
}

// Enhanced synthetic log generation with full fab hierarchy
export function getSampleLogs(): Record<string, string> {
  return {
    'etch_tool_json.json': JSON.stringify({
      FabID: "FAB_01",
      EquipmentID: "ETCH_TOOL_01",
      ChamberID: "CH_A",
      RecipeID: "RCP_POLYETCH_02",
      LotID: "LOT_2026_0305",
      RunID: "RUN_ET01_001",
      Timestamp: "2026-03-05T11:00:00Z",
      ProcessSteps: [
        { StepID: 1, StepName: "Pump Down", Timestamp: "2026-03-05T11:00:05Z", Parameters: { Temperature: { value: 25, unit: "C" }, Pressure: { value: 760, unit: "Torr" }, GasFlow: { value: 0, unit: "sccm" } } },
        { StepID: 2, StepName: "Gas Stabilization", Timestamp: "2026-03-05T11:02:10Z", Parameters: { Temperature: { value: 80, unit: "C" }, Pressure: { value: 0.5, unit: "Torr" }, GasFlow: { value: 200, unit: "sccm" } } },
        { StepID: 3, StepName: "Plasma Etch", Timestamp: "2026-03-05T11:05:30Z", Parameters: { Temperature: { value: 120, unit: "C" }, Pressure: { value: 0.8, unit: "Torr" }, RF_Power: { value: 500, unit: "W" }, GasFlow: { value: 350, unit: "sccm" } } },
        { StepID: 4, StepName: "Main Etch", Timestamp: "2026-03-05T11:10:00Z", Parameters: { Temperature: { value: 120, unit: "C" }, Pressure: { value: 0.75, unit: "Torr" }, RF_Power: { value: 480, unit: "W" }, GasFlow: { value: 340, unit: "sccm" } } },
        { StepID: 5, StepName: "Cool Down", Timestamp: "2026-03-05T11:15:00Z", Parameters: { Temperature: { value: 40, unit: "C" }, Pressure: { value: 200, unit: "Torr" }, GasFlow: { value: 50, unit: "sccm" } } },
      ]
    }, null, 2),

    'deposition_csv.csv': `timestamp,equipment_id,chamber_id,parameter,value,unit,step_id,recipe_name,run_id
2026-03-05T11:00:00,DEP_TOOL_01,CH_B,temperature,400,C,Preheat,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:00:05,DEP_TOOL_01,CH_B,pressure,2.5,Torr,Preheat,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:00:10,DEP_TOOL_01,CH_B,gas_flow,500,sccm,Preheat,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:02:00,DEP_TOOL_01,CH_B,temperature,420,C,Deposition,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:02:05,DEP_TOOL_01,CH_B,pressure,2.8,Torr,Deposition,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:02:10,DEP_TOOL_01,CH_B,rf_power,800,W,Deposition,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:04:00,DEP_TOOL_01,CH_B,temperature,415,C,Stabilize,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:04:05,DEP_TOOL_01,CH_B,pressure,2.6,Torr,Stabilize,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:04:10,DEP_TOOL_01,CH_B,gas_flow,480,sccm,Stabilize,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:06:00,DEP_TOOL_01,CH_B,temperature,30,C,Cool Down,CVD_OXIDE_01,RUN_DT01_001
2026-03-05T11:06:05,DEP_TOOL_01,CH_B,pressure,760,Torr,Cool Down,CVD_OXIDE_01,RUN_DT01_001`,

    'euv_scanner_syslog.log': `Mar 05 11:00:08 EUV_SCAN_01 SENSOR fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Pump_Down rf_power=480 temperature=22 pressure=1.2
Mar 05 11:00:15 EUV_SCAN_01 SENSOR fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Pump_Down laser_power=1200 wavelength=13.5
Mar 05 11:01:02 EUV_SCAN_01 ALARM fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Exposure alarm_code=ALM_TEMP_HIGH_003 severity=alarm temperature=85 rf_power=520
Mar 05 11:01:30 EUV_SCAN_01 WARNING fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Exposure severity=warning pressure=0.3 gas_flow=150
Mar 05 11:02:00 EUV_SCAN_01 SENSOR fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Exposure temperature=45 pressure=0.8
Mar 05 11:02:30 EUV_SCAN_01 SENSOR fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Exposure rf_power=500 gas_flow=300
Mar 05 11:03:00 EUV_SCAN_01 WARNING fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Wafer_Unload severity=warning temperature=78
Mar 05 11:03:30 EUV_SCAN_01 SENSOR fab_id=FAB_01 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_06 step=Wafer_Unload temperature=35 pressure=1.0`,

    'metrology_kv.log': `timestamp=2026-03-05T11:30:05 fab_id=FAB_02 tool_id=METRO_TOOL_01 chamber_id=CH_METRO recipe_name=RCP_CD_MEASURE_01 recipe_step=Measure temperature=23.5 humidity=45.2 vibration=0.002
timestamp=2026-03-05T11:30:10 fab_id=FAB_02 tool_id=METRO_TOOL_01 chamber_id=CH_METRO recipe_name=RCP_CD_MEASURE_01 recipe_step=Measure parameter=cd_width value=32.5 unit=nm
timestamp=2026-03-05T11:30:15 fab_id=FAB_02 tool_id=METRO_TOOL_01 chamber_id=CH_METRO recipe_name=RCP_CD_MEASURE_01 recipe_step=Measure parameter=overlay value=1.2 unit=nm
timestamp=2026-03-05T11:30:20 fab_id=FAB_02 tool_id=METRO_TOOL_01 chamber_id=CH_METRO recipe_name=RCP_CD_MEASURE_01 recipe_step=Inspect temperature=23.6 humidity=45.1 vibration=0.003
timestamp=2026-03-05T11:30:25 fab_id=FAB_02 tool_id=METRO_TOOL_01 chamber_id=CH_METRO recipe_name=RCP_CD_MEASURE_01 recipe_step=Inspect parameter=thickness value=150.3 unit=nm
timestamp=2026-03-05T11:30:35 fab_id=FAB_02 tool_id=METRO_TOOL_01 chamber_id=CH_METRO recipe_name=RCP_CD_MEASURE_01 recipe_step=Inspect event_type=ALARM alarm_code=ALM_CD_OOB_007 severity=warning parameter=cd_width value=38.9 unit=nm`,

    'binary_hex.log': `# TOOL: ETCH_TOOL_06 | CHAMBER: CH_B | FAB: FAB_01 | RECIPE: RCP_DRYETCH_09 | FORMAT: HEX_ASCII_V1
45 54 43 48 5F 54 4F 4F 4C 5F 30 36 20 54 45 4D 50 3D 31 32 30 43 20 50 52 45 53 53 3D 30 2E 38 54`,

    'plasma_etch_01.json': JSON.stringify([
      { timestamp: "2026-03-10T08:00:01Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Pump Down", event_type: "STEP_START", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Step Pump Down initiated" },
      { timestamp: "2026-03-10T08:00:15Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Pump Down", event_type: "PARAMETER_READING", parameter: "pressure", value: 743.2, unit: "Torr", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:00:30Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Pump Down", event_type: "PARAMETER_READING", parameter: "temperature", value: 24.8, unit: "C", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:02:05Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Pump Down", event_type: "STEP_END", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Pump Down complete. Base pressure reached." },
      { timestamp: "2026-03-10T08:02:06Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Gas Stabilization", event_type: "STEP_START", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Step Gas Stabilization initiated" },
      { timestamp: "2026-03-10T08:02:20Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Gas Stabilization", event_type: "PARAMETER_READING", parameter: "gas_flow", value: 185.0, unit: "sccm", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:02:35Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Gas Stabilization", event_type: "PARAMETER_READING", parameter: "pressure", value: 0.48, unit: "Torr", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:04:00Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Gas Stabilization", event_type: "STEP_END", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Gas flow stabilized" },
      { timestamp: "2026-03-10T08:04:01Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Plasma Strike", event_type: "STEP_START", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "RF power ramping for plasma ignition" },
      { timestamp: "2026-03-10T08:04:10Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Plasma Strike", event_type: "PARAMETER_READING", parameter: "rf_power", value: 320.5, unit: "W", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:04:22Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Plasma Strike", event_type: "ALARM", parameter: "rf_power", value: 612.0, unit: "W", alarm_code: "ALM_RF_OVERPWR_001", severity: "WARNING", message: "RF power exceeded setpoint threshold during strike" },
      { timestamp: "2026-03-10T08:06:00Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Main Etch", event_type: "STEP_START", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Main Etch step commenced" },
      { timestamp: "2026-03-10T08:06:15Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Main Etch", event_type: "PARAMETER_READING", parameter: "rf_power", value: 490.0, unit: "W", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:06:30Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Main Etch", event_type: "PARAMETER_READING", parameter: "pressure", value: 0.77, unit: "Torr", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:06:45Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Main Etch", event_type: "PARAMETER_READING", parameter: "gas_flow", value: 342.1, unit: "sccm", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:07:00Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Main Etch", event_type: "PARAMETER_READING", parameter: "temperature", value: 121.5, unit: "C", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:14:00Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Main Etch", event_type: "STEP_END", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Main Etch complete. Endpoint detected." },
      { timestamp: "2026-03-10T08:14:01Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Cool Down", event_type: "STEP_START", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Cool Down step initiated. RF off." },
      { timestamp: "2026-03-10T08:15:30Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Cool Down", event_type: "PARAMETER_READING", parameter: "temperature", value: 65.2, unit: "C", alarm_code: null, severity: null, message: null },
      { timestamp: "2026-03-10T08:18:00Z", tool_id: "ETCH_TOOL_03", chamber_id: "CH_A", recipe_name: "RCP_POLYETCH_05", recipe_step: "Cool Down", event_type: "STEP_END", parameter: null, value: null, unit: null, alarm_code: null, severity: null, message: "Cool Down complete. Wafer transfer enabled." },
    ], null, 2),

    'pvd_sputter_01.csv': `timestamp,tool_id,chamber_id,recipe_name,recipe_step,event_type,parameter,value,unit,alarm_code,severity,message
2026-03-10T10:00:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,STEP_START,,,,,,Pump Down initiated
2026-03-10T10:00:15Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,PARAMETER_READING,pressure,750.0,Torr,,,
2026-03-10T10:00:30Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,PARAMETER_READING,temperature,22.5,C,,,
2026-03-10T10:01:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,PARAMETER_READING,pressure,120.4,Torr,,,
2026-03-10T10:01:30Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,PARAMETER_READING,pressure,1.2,Torr,,,
2026-03-10T10:02:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,PARAMETER_READING,pressure,0.005,Torr,,,
2026-03-10T10:02:10Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pump Down,STEP_END,,,,,,Base pressure achieved
2026-03-10T10:02:11Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Ar Backfill,STEP_START,,,,,,Argon backfill for sputter atmosphere
2026-03-10T10:02:25Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Ar Backfill,PARAMETER_READING,gas_flow,150.0,sccm,,,
2026-03-10T10:03:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Ar Backfill,PARAMETER_READING,gas_flow,152.3,sccm,,,
2026-03-10T10:03:20Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Ar Backfill,STEP_END,,,,,,Ar flow stable
2026-03-10T10:03:21Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pre-Sputter,STEP_START,,,,,,Target conditioning pre-sputter initiated
2026-03-10T10:03:35Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pre-Sputter,PARAMETER_READING,rf_power,100.0,W,,,
2026-03-10T10:04:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pre-Sputter,PARAMETER_READING,temperature,45.1,C,,,
2026-03-10T10:04:30Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pre-Sputter,PARAMETER_READING,rf_power,600.0,W,,,
2026-03-10T10:05:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Pre-Sputter,STEP_END,,,,,,Pre-sputter complete
2026-03-10T10:05:01Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,STEP_START,,,,,,Main sputter deposition started
2026-03-10T10:05:15Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,PARAMETER_READING,rf_power,800.0,W,,,
2026-03-10T10:05:30Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,PARAMETER_READING,temperature,78.4,C,,,
2026-03-10T10:05:45Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,PARAMETER_READING,gas_flow,148.9,sccm,,,
2026-03-10T10:06:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,PARAMETER_READING,pressure,0.0034,Torr,,,
2026-03-10T10:06:30Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,ALARM,temperature,112.7,C,ALM_TEMP_HIGH_003,WARNING,Chuck temperature above limit
2026-03-10T10:07:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,PARAMETER_READING,rf_power,799.5,W,,,
2026-03-10T10:09:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Deposition,STEP_END,,,,,,Deposition complete
2026-03-10T10:09:01Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Cool Down,STEP_START,,,,,,RF off. N2 purge active.
2026-03-10T10:10:00Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Cool Down,PARAMETER_READING,temperature,55.0,C,,,
2026-03-10T10:11:30Z,PVD_TOOL_01,CH_A,RCP_TiN_SPUTTER_02,Cool Down,STEP_END,,,,,,Cool Down complete`,

    'euv_scanner_02.log': `Mar 10 11:00:00 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Load event=STEP_START msg="Wafer loaded onto chuck"
Mar 10 11:00:05 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Load parameter=temperature value=22.1 unit=C alarm_code=None
Mar 10 11:00:10 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Load parameter=pressure value=0.9 unit=Torr alarm_code=None
Mar 10 11:00:20 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Load event=STEP_END msg="Wafer load complete. Vacuum seal confirmed."
Mar 10 11:00:21 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Reticle_Align event=STEP_START msg="Reticle alignment sequence initiated"
Mar 10 11:00:35 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Reticle_Align parameter=temperature value=22.3 unit=C alarm_code=None
Mar 10 11:00:50 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Reticle_Align parameter=pressure value=0.85 unit=Torr alarm_code=None
Mar 10 11:01:10 EUV_SCAN_02 ALARM[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Reticle_Align parameter=pressure value=1.4 unit=Torr alarm_code=ALM_PRESS_DRIFT_011 severity=WARNING msg="Reticle chamber pressure drifting above nominal"
Mar 10 11:01:20 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Reticle_Align event=STEP_END msg="Alignment complete. Overlay error within spec."
Mar 10 11:01:21 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure event=STEP_START msg="EUV exposure step started. Source on."
Mar 10 11:01:30 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure parameter=rf_power value=480.0 unit=W alarm_code=None
Mar 10 11:01:45 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure parameter=temperature value=23.0 unit=C alarm_code=None
Mar 10 11:02:00 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure parameter=gas_flow value=55.0 unit=sccm alarm_code=None
Mar 10 11:02:15 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure parameter=pressure value=0.88 unit=Torr alarm_code=None
Mar 10 11:02:45 EUV_SCAN_02 ALARM[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure parameter=rf_power value=540.1 unit=W alarm_code=ALM_RF_OVERPWR_002 severity=WARNING msg="Source power transient spike detected"
Mar 10 11:03:00 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure parameter=rf_power value=479.8 unit=W alarm_code=None
Mar 10 11:03:30 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Exposure event=STEP_END msg="Exposure complete. Dose confirmed within spec."
Mar 10 11:03:31 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Unload event=STEP_START msg="Wafer unload sequence initiated"
Mar 10 11:03:45 EUV_SCAN_02 SENSOR[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Unload parameter=pressure value=760.0 unit=Torr alarm_code=None
Mar 10 11:04:00 EUV_SCAN_02 PROCESS[1042]: tool_id=EUV_SCAN_02 chamber_id=CH_EUV recipe=RCP_EUV_LITHO_07 step=Wafer_Unload event=STEP_END msg="Wafer unload complete. Robot transfer ready."`,

    'ald_tool_01.kv': `timestamp=2026-03-10T12:00:00Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge event_type=STEP_START alarm_code=None message="Purge cycle initiated"
timestamp=2026-03-10T12:00:10Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge event_type=PARAMETER_READING parameter=gas_flow value=300.0 unit=sccm alarm_code=None
timestamp=2026-03-10T12:00:20Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge event_type=PARAMETER_READING parameter=pressure value=1.05 unit=Torr alarm_code=None
timestamp=2026-03-10T12:00:30Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge event_type=PARAMETER_READING parameter=temperature value=250.0 unit=C alarm_code=None
timestamp=2026-03-10T12:00:45Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge event_type=STEP_END alarm_code=None message="Purge complete"
timestamp=2026-03-10T12:00:46Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Precursor_A_Dose event_type=STEP_START alarm_code=None message="HfCl4 precursor dose started"
timestamp=2026-03-10T12:01:00Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Precursor_A_Dose event_type=PARAMETER_READING parameter=gas_flow value=25.0 unit=sccm alarm_code=None
timestamp=2026-03-10T12:01:10Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Precursor_A_Dose event_type=PARAMETER_READING parameter=pressure value=1.22 unit=Torr alarm_code=None
timestamp=2026-03-10T12:01:20Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Precursor_A_Dose event_type=PARAMETER_READING parameter=temperature value=251.3 unit=C alarm_code=None
timestamp=2026-03-10T12:01:30Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Precursor_A_Dose event_type=STEP_END alarm_code=None message="HfCl4 dose complete"
timestamp=2026-03-10T12:01:31Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge_A event_type=STEP_START alarm_code=None message="Post-precursor purge started"
timestamp=2026-03-10T12:01:40Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge_A event_type=PARAMETER_READING parameter=gas_flow value=300.0 unit=sccm alarm_code=None
timestamp=2026-03-10T12:02:35Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Oxidant_Dose event_type=ALARM parameter=pressure value=1.85 unit=Torr alarm_code=ALM_PRESS_SPIKE_005 severity=WARNING message="Pressure spike during H2O dose. Valve timing check recommended."
timestamp=2026-03-10T12:02:55Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Oxidant_Dose event_type=STEP_END alarm_code=None message="H2O dose complete"
timestamp=2026-03-10T12:03:10Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge_B event_type=PARAMETER_READING parameter=gas_flow value=300.0 unit=sccm alarm_code=None
timestamp=2026-03-10T12:03:20Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge_B event_type=PARAMETER_READING parameter=temperature value=250.5 unit=C alarm_code=None
timestamp=2026-03-10T12:03:30Z tool_id=ALD_TOOL_01 chamber_id=CH_ALD recipe_name=RCP_HfO2_ALD_04 recipe_step=Purge_B event_type=STEP_END alarm_code=None message="Purge B complete. ALD cycle 1 done."`,

    'etch_tool_06_binary.hex': `# TOOL: ETCH_TOOL_06 | CHAMBER: CH_B | RECIPE: RCP_DRYETCH_09 | FORMAT: HEX_PACKED_V2
# FIELDS: [UNIX_TS_4B][TOOL_ID_8B][CHAMBER_ID_4B][STEP_ID_1B][EVENT_TYPE_1B][PARAM_ID_1B][VALUE_4B_FLOAT][ALARM_1B][CHECKSUM_1B]
# EVENT_TYPE: 01=STEP_START 02=STEP_END 03=PARAMETER_READING 04=ALARM
# PARAM_ID:   01=temperature 02=pressure 03=rf_power 04=gas_flow FF=N/A
# ALARM_CODE: 00=None A1=ALM_TEMP_HIGH_003 A2=ALM_RF_OVERPWR_001 A3=ALM_PRESS_DRIFT_011 A4=ALM_GASFLOW_HIGH_007
67CE 5200 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0101 FF00 0000 0000 7A
67CE 5210 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0103 0242 3C00 0000 8B
67CE 5220 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0103 0141 C800 0000 9C
67CE 5300 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0301 FF00 0000 0000 36
67CE 5310 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0303 0343 9600 0000 47
67CE 5330 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0304 0244 1800 00A2 69
67CE 5350 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0401 FF00 0000 0000 8B
67CE 5360 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0403 0344 1400 0000 9C
67CE 5370 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0403 0142 F200 0000 AD
67CE 53C0 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0404 0143 8800 00A1 F2
67CE 53E0 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0402 FF00 0000 0000 14
67CE 53E1 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0501 FF00 0000 0000 25
67CE 5400 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0503 0142 8400 0000 36
67CE 5460 4554 4348 5F54 4F4F 4C5F 3036 4348 5F42 0502 FF00 0000 0000 69`,

    'secs_gem_drift.log': `========================================================================
SECS/GEM MESSAGE LOG — TOOL: CVD-TOOL-12  CHAMBER: CH_CVD  FAB: FAB_03  RECIPE: R_CVD_SiN_V2  DATE: 2024-07-15
Scenario: Gradual temperature drift + duplicate S-block IDs
========================================================================
[2024-07-15T06:00:00] S1F3     HOST→EQP     Status Request
[2024-07-15T06:00:02] S1F4     EQP→HOST     Status Reply: READY
[2024-07-15T06:00:10] S2F41    HOST→EQP     Start Recipe R_CVD_SiN_V2
[2024-07-15T06:00:20] S6F11    EQP→HOST     TEMP_SENSOR=301.1
[2024-07-15T06:00:35] S6F11    EQP→HOST     TEMP_SENSOR=303.4
[2024-07-15T06:00:50] S6F11    EQP→HOST     TEMP_SENSOR=306.8
[2024-07-15T06:01:05] S6F11    EQP→HOST     TEMP_SENSOR=312.2
[2024-07-15T06:01:20] S6F11    EQP→HOST     TEMP_SENSOR=319.9 [DRIFT WARNING: +18.8C/min]  [!ANOMALY:OUT_OF_RANGE:GradualDrift]
[2024-07-15T06:01:35] S6F11    EQP→HOST     TEMP_SENSOR=329.5 [DRIFT CONTINUING]  [!ANOMALY:OUT_OF_RANGE:GradualDrift]
[2024-07-15T06:01:50] S6F11    EQP→HOST     TEMP_SENSOR=344.7 [DRIFT CONTINUING]  [!ANOMALY:OUT_OF_RANGE:GradualDrift]
[2024-07-15T06:02:00] S5F1     EQP→HOST     Alarm: ALID=0x1A 'Thermal drift out of spec'  [!ANOMALY:ALARM]
[2024-07-15T06:02:00] S5F1     EQP→HOST     Alarm: ALID=0x1A [DUPLICATE BLOCK ID]  [!ANOMALY:CORRUPT:DuplicateBlockID]
[2024-07-15T06:02:05] S2F41    HOST→EQP     ABORT command sent
[2024-07-15T06:02:10] S6F11    EQP→HOST     Event: ProcessAborted [S2F42 ACK MISSING]  [!ANOMALY:MISSING_FIELD:S2F42_Ack]
[2024-07-15T06:10:00] S1F13    HOST→EQP     Re-establish comms after 470s gap  [!ANOMALY:TS_GAP:470s]
[2024-07-15T06:10:01] S1F14    EQP→HOST     Comms re-established
[2024-07-15T06:09:58] S6F11    EQP→HOST     Event: SafetyReset [TIMESTAMP REVERSAL]  [!ANOMALY:TS_REVERSAL]`,

    'pvd_alarm_flapping.csv': `timestamp,tool_id,fab_id,chamber_id,recipe_name,alarm_code,severity,message,anomaly_flag
2024-07-15 07:00:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,EVT_001,info,Recipe loaded: RCP_PVD_Cu_V1,
2024-07-15 07:02:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,EVT_002,info,Process started: LOT_PVD_0715,
2024-07-15 07:10:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_201,warning,Target power instability,ALARM
2024-07-15 07:10:15,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_201,warning,Target power instability cleared,ALARM:Flapping
2024-07-15 07:10:30,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_201,warning,Target power instability,ALARM:Flapping
2024-07-15 07:10:45,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_201,warning,Target power instability cleared,ALARM:Flapping
2024-07-15 07:11:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_201,warning,Target power instability,ALARM:Flapping
2024-07-15 07:11:15,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_201,warning,Target power instability cleared,ALARM:Flapping
2024-07-15 07:20:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_301,alarm,Chamber vacuum loss ACTIVE,ALARM:NeverCleared
2024-07-15 07:21:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_302,alarm,Shutter mechanism jammed ACTIVE,ALARM:NeverCleared
2024-07-15 07:22:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,ALM_301,info,Chamber vacuum loss severity downgraded,CORRUPT:SeverityDowngrade
2024-07-15 07:30:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,,warning,Unknown parameter deviation,MISSING_FIELD:AlarmCode
2024-07-15 11:45:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,EVT_010,info,Production resume [GAP: 4.4hr],TS_GAP:4.4hr
2024-07-15 11:43:00,PVD-TOOL-01,FAB_03,CH_PVD,RCP_PVD_Cu_V1,EVT_009,info,PM complete [TS REVERSAL],TS_REVERSAL`,

    // base64-encoded real Parquet binary — see parquetSample.ts (CMP wafer, 120 events, FAB_02)
    'cmp_wafer_01.parquet': CMP_WAFER_PARQUET_B64,


    'multi_chamber_etch.json': JSON.stringify([
      {
        FabID: "FAB_01", EquipmentID: "ETCH_TOOL_02", ChamberID: "CH_A", RecipeID: "RCP_SI_ETCH_01", RunID: "RUN_ET02_001", LotID: "LOT_2026_0306",
        ProcessSteps: [
          { StepID: 1, StepName: "Pump Down", Timestamp: "2026-03-06T09:00:00Z", Parameters: { Temperature: { value: 22, unit: "C" }, Pressure: { value: 750, unit: "Torr" } } },
          { StepID: 2, StepName: "Plasma Etch", Timestamp: "2026-03-06T09:05:00Z", Parameters: { Temperature: { value: 150, unit: "C" }, Pressure: { value: 0.6, unit: "Torr" }, RF_Power: { value: 550, unit: "W" }, GasFlow: { value: 400, unit: "sccm" } } },
          { StepID: 3, StepName: "Over Etch", Timestamp: "2026-03-06T09:10:00Z", Parameters: { Temperature: { value: 155, unit: "C" }, Pressure: { value: 0.65, unit: "Torr" }, RF_Power: { value: 530, unit: "W" } } },
        ]
      },
      {
        FabID: "FAB_01", EquipmentID: "ETCH_TOOL_02", ChamberID: "CH_B", RecipeID: "RCP_SI_ETCH_01", RunID: "RUN_ET02_002", LotID: "LOT_2026_0306",
        ProcessSteps: [
          { StepID: 1, StepName: "Pump Down", Timestamp: "2026-03-06T09:15:00Z", Parameters: { Temperature: { value: 23, unit: "C" }, Pressure: { value: 755, unit: "Torr" } } },
          { StepID: 2, StepName: "Plasma Etch", Timestamp: "2026-03-06T09:20:00Z", Parameters: { Temperature: { value: 148, unit: "C" }, Pressure: { value: 0.62, unit: "Torr" }, RF_Power: { value: 545, unit: "W" }, GasFlow: { value: 395, unit: "sccm" } } },
          { StepID: 3, StepName: "Over Etch", Timestamp: "2026-03-06T09:25:00Z", Parameters: { Temperature: { value: 152, unit: "C" }, Pressure: { value: 0.68, unit: "Torr" }, RF_Power: { value: 525, unit: "W" } } },
        ]
      }
    ], null, 2),
  };
}

// Generate streaming simulation data
export function generateStreamEvent(toolId: string, chamberId: string, recipeName: string, stepName: string, runId: string): ParsedEvent {
  const params = ['temperature', 'pressure', 'rf_power', 'gas_flow'];
  const param = params[Math.floor(Math.random() * params.length)];
  const ranges: Record<string, { base: number; var: number; unit: string }> = {
    temperature: { base: 120, var: 30, unit: 'C' },
    pressure: { base: 1.0, var: 0.5, unit: 'Torr' },
    rf_power: { base: 500, var: 50, unit: 'W' },
    gas_flow: { base: 300, var: 80, unit: 'sccm' },
  };
  const r = ranges[param];
  const value = r.base + (Math.random() - 0.5) * r.var * 2;
  const isAlarm = Math.random() < 0.05;
  const isWarning = !isAlarm && Math.random() < 0.1;

  return makeEvent({
    timestamp: new Date().toISOString(),
    fab_id: 'FAB_01',
    tool_id: toolId,
    chamber_id: chamberId,
    recipe_name: recipeName,
    recipe_step: stepName,
    event_type: isAlarm ? 'alarm' : isWarning ? 'warning' : 'sensor',
    parameter: param,
    value: value.toFixed(2),
    unit: r.unit,
    alarm_code: isAlarm ? `ALM_${param.toUpperCase()}_OOR` : undefined,
    run_id: runId,
    severity: isAlarm ? 'alarm' : isWarning ? 'warning' : 'info',
  });
}
