import { useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertCircle, CheckCircle2, Clock, ChevronRight, Cpu, Box,
  BookOpen, Layers, AlertTriangle, TrendingUp, TrendingDown,
  Minus, Info, Thermometer, Zap, Wind, Gauge, Activity,
  ShieldAlert, TriangleAlert,
} from 'lucide-react';
import type { ParsedEvent } from '@/lib/logParser';

interface AlarmInvestigationProps {
  events: ParsedEvent[];
}

// ---------------------------------------------------------------------------
// Alarm diagnosis — structured, plain-English explanations
// ---------------------------------------------------------------------------

interface AlarmDiagnosis {
  severity: 'critical' | 'alarm' | 'warning';
  icon: 'thermometer' | 'zap' | 'wind' | 'gauge' | 'activity' | 'shield' | 'alert';
  badge: string;                  // short badge text, e.g. "THRESHOLD EXCEEDED"
  headline: string;               // one sentence: what is wrong right now
  problem: string;                // 2-3 sentences: plain English, what the alarm means
  risk: string;                   // what happens if this is ignored / why it matters
  steps: string[];                // ordered action items for the engineer
}

// ---------------------------------------------------------------------------
// Rule table — each rule matches an alarm code pattern and returns a builder
// ---------------------------------------------------------------------------

type DiagBuilder = (param: string, val: string, unit: string, prev: number | null) => AlarmDiagnosis;

const ALARM_RULES: Array<{ pattern: RegExp; build: DiagBuilder }> = [
  // ── Temperature high ────────────────────────────────────────────────────
  {
    pattern: /TEMP_HIGH|OVER_TEMP|TEMP_SPIKE|ALM_TEMP_HIGH/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'thermometer',
      badge: 'OVERTEMPERATURE',
      headline: `Chamber temperature has exceeded its safe operating limit.`,
      problem: `The ${param} sensor recorded ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, rising from a previous reading of ${prev}${unit ? ' ' + unit : ''}` : ''}. This value is above the maximum allowed by the process recipe. The alarm was raised to stop the process step before conditions worsen.`,
      risk: `Running above the thermal limit risks wafer warping, photoresist decomposition, and damage to the process kit (heater, electrostatic chuck, or edge ring). Sustained overtemperature can cause permanent tool hardware damage and catastrophic yield loss.`,
      steps: [
        'Verify coolant supply flow rate and inlet temperature.',
        'Check heater PID setpoints against the recipe specification.',
        'Inspect thermocouple connections — a loose TC can cause runaway control.',
        'Review recent process history for gradual drift indicating heater aging.',
      ],
    }),
  },

  // ── Temperature low ──────────────────────────────────────────────────────
  {
    pattern: /TEMP_LOW|UNDER_TEMP/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'thermometer',
      badge: 'UNDERTEMPERATURE',
      headline: `Chamber temperature has dropped below the minimum process threshold.`,
      problem: `The ${param} sensor read ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, down from ${prev}${unit ? ' ' + unit : ''}` : ''}. The process requires a minimum temperature to sustain the intended chemical reactions. The alarm stops the step to prevent incomplete or incorrect processing.`,
      risk: `Below-spec temperatures cause incomplete reactions (e.g. partial etch, poor film adhesion) and may leave residues on the wafer. The resulting devices will be out of specification.`,
      steps: [
        'Check heater output power — confirm it is not at zero or in fault mode.',
        'Inspect thermocouple for open-circuit condition.',
        'Verify recipe setpoint and confirm the temperature ramp was completed before the step started.',
      ],
    }),
  },

  // ── RF power / interlock ─────────────────────────────────────────────────
  {
    pattern: /RF_INTERLOCK|RF_POWER_FAULT|RF_FAULT|ALM_RF_OVERPWR|RF_OVERPWR/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'zap',
      badge: 'RF INTERLOCK',
      headline: `RF power delivery exceeded the safe limit — the interlock has cut the RF output.`,
      problem: `The RF generator delivered ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, spiking from ${prev}${unit ? ' ' + unit : ''}` : ''}. This exceeds the maximum the process recipe permits. The interlock is a protective mechanism that immediately disables RF power to prevent hardware damage.`,
      risk: `Excessive RF power causes arc discharge inside the chamber, physically damaging the RF electrode and match network. The plasma becomes unstable, producing non-uniform etching and micro-masking. Repeated arc events can contaminate the chamber and destroy RF components.`,
      steps: [
        'Do NOT re-enable RF until the root cause is identified.',
        'Check RF match network auto-tune status — a stuck match causes power reflection spikes.',
        'Inspect plasma ignition conditions (pressure, gas flow) — unstable ignition causes power overshoot.',
        'Verify that the recipe power setpoint has not been accidentally changed.',
        'Check for impedance mismatch caused by a degraded electrode or process kit.',
      ],
    }),
  },

  // ── Pressure (low / drift) ───────────────────────────────────────────────
  {
    pattern: /PRESSURE_LOW|LOW_PRESSURE|PRESS_LOW|ALM_PRESS_DRIFT|ALM_PRESS/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'gauge',
      badge: 'PRESSURE FAULT',
      headline: `Chamber pressure is outside the process window.`,
      problem: `The pressure reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, shifted from ${prev}${unit ? ' ' + unit : ''}` : ''}. Process pressure must stay within a narrow range for the recipe chemistry to work correctly. A deviation like this indicates a hardware issue — not a normal variation.`,
      risk: `Pressure directly controls etch rate, uniformity, and gas-phase chemistry. Running at the wrong pressure produces non-uniform etching, incorrect critical dimensions (CD), and selectivity failures. If pressure is collapsing, it may indicate a vacuum leak — a safety concern.`,
      steps: [
        'Check throttle valve position and verify it is responding to pressure control commands.',
        'Inspect foreline pressure — a degraded roughing pump raises base pressure.',
        'Check for vacuum leaks around chamber door seals, feedthroughs, and fittings.',
        'Verify gas flow is at the recipe setpoint — a flow drop causes pressure to fall.',
      ],
    }),
  },

  // ── Vacuum failure ───────────────────────────────────────────────────────
  {
    pattern: /VACUUM_FAULT|VACUUM_FAILURE|VAC_FAIL|VAC_FAULT/i,
    build: (_param, _val, _unit, _prev) => ({
      severity: 'critical',
      icon: 'gauge',
      badge: 'VACUUM FAILURE',
      headline: `The vacuum system cannot maintain chamber pressure — process is halted.`,
      problem: `The chamber failed to reach or hold the required base pressure. This is not a process parameter drift — it is a hardware failure. The system has shut down to prevent unsafe conditions.`,
      risk: `Without adequate vacuum, process gases cannot be properly controlled and wafers are exposed to contamination and reactive species at dangerous concentrations. A gross leak could allow atmospheric air into a reactive gas environment, creating a chemical hazard.`,
      steps: [
        'DO NOT open the chamber until the system is safely vented per SOP.',
        'Check turbo pump and roughing pump status on the pump controller.',
        'Inspect gate valve operation — a stuck-open gate valve prevents base pressure.',
        'Check all chamber seals (door O-ring, viewport seals, feedthrough flanges).',
        'Contact facilities if pump status shows a fault — do not bypass interlocks.',
      ],
    }),
  },

  // ── Gas flow high / gas leak ─────────────────────────────────────────────
  {
    pattern: /GAS_LEAK|GAS_FLOW_HIGH|GASFLOW_HIGH|ALM_GASFLOW_HIGH/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'wind',
      badge: 'GAS FLOW ANOMALY',
      headline: `Gas flow is significantly above the recipe setpoint — possible MFC fault or leak.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, up from ${prev}${unit ? ' ' + unit : ''}` : ''}. This far exceeds the expected process flow, which means either the mass flow controller (MFC) has lost regulation, or gas is bypassing the flow path (indicating a leak or stuck valve).`,
      risk: `Excess process gas changes the etch chemistry, alters selectivity ratios, and produces non-uniform results across the wafer. If the gas is toxic or flammable, a significant over-delivery or leak is a direct safety risk to personnel.`,
      steps: [
        'Disable the gas line immediately via the gas panel if a leak is suspected.',
        'Check MFC actual vs. setpoint — a stuck-open MFC flows full-scale regardless of setpoint.',
        'Inspect downstream fittings and connections for the affected gas line.',
        'Verify upstream supply pressure has not surged (a regulator failure can cause this).',
        'Recalibrate or replace the MFC if it fails a zero/span check.',
      ],
    }),
  },

  // ── Gas flow low ─────────────────────────────────────────────────────────
  {
    pattern: /GAS_FLOW_LOW|GASFLOW_LOW|FLOW_LOW/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'wind',
      badge: 'LOW GAS FLOW',
      headline: `Gas flow has dropped below the minimum required by the recipe.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, down from ${prev}${unit ? ' ' + unit : ''}` : ''}. The process step requires a specific gas flow to sustain the correct plasma chemistry. Insufficient flow starves the reaction.`,
      risk: `Low gas flow causes the plasma chemistry to shift — etch rates drop, uniformity degrades, and byproducts accumulate. The resulting wafers will have incorrect CD (critical dimensions) and may fail electrical test.`,
      steps: [
        'Check MFC setpoint and verify it matches the recipe.',
        'Inspect upstream gas supply cylinder pressure — a near-empty cylinder causes flow loss.',
        'Check for a stuck-closed pneumatic valve on the gas line.',
        'Recalibrate MFC zero if flow reads non-zero but gas is not flowing.',
      ],
    }),
  },

  // ── Generic interlock ────────────────────────────────────────────────────
  {
    pattern: /INTERLOCK/i,
    build: (param, val, unit, _prev) => ({
      severity: 'critical',
      icon: 'shield',
      badge: 'SAFETY INTERLOCK',
      headline: `A safety interlock was triggered — process halted to protect equipment and personnel.`,
      problem: `An interlock condition was detected on ${param}${val ? ` (value: ${val}${unit ? ' ' + unit : ''})` : ''}. Interlocks are hard-wired safety stops that activate when a monitored condition goes outside a safe boundary. They cannot be bypassed without resolving the underlying condition.`,
      risk: `Interlocks exist to prevent equipment damage, wafer loss, or hazardous conditions. Attempting to override an active interlock without understanding the root cause can cause irreversible hardware damage or create a safety incident.`,
      steps: [
        'Identify which specific interlock fired — check the tool interlock status screen.',
        'Do NOT override or bypass the interlock.',
        'Resolve the underlying out-of-limit condition first.',
        'After resolution, follow the tool-specific interlock reset procedure.',
      ],
    }),
  },

  // ── Drift ────────────────────────────────────────────────────────────────
  {
    pattern: /DRIFT/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'activity',
      badge: 'PARAMETER DRIFT',
      headline: `${param || 'A process parameter'} is drifting outside the acceptable control window.`,
      problem: `The value has moved to ${val}${unit ? ' ' + unit : ''}${prev !== null ? ` from ${prev}${unit ? ' ' + unit : ''}` : ''}. Unlike a sudden spike, drift means the parameter is slowly moving out of spec — which often points to a degrading component (sensor, actuator, or process kit) rather than a sudden fault.`,
      risk: `Gradual drift is particularly dangerous because it can go unnoticed across many wafers before yield impact is detected. Continued operation produces wafers with slowly changing CD or film properties — all appearing within spec on individual wafer metrology but trending out over a batch.`,
      steps: [
        'Review the parameter trend over the last 10-20 runs, not just this event.',
        'Check sensor calibration — drift often starts with a sensor reading offset.',
        'Inspect the actuator responsible for controlling this parameter (e.g. heater, MFC, throttle valve).',
        'Consider scheduling preventive maintenance if drift is confirmed across multiple runs.',
      ],
    }),
  },
];

// ---------------------------------------------------------------------------
// Fallback — infer from parameter name when no alarm code matches
// ---------------------------------------------------------------------------

function inferFromParamName(
  param: string,
  val: string,
  unit: string,
  event: ParsedEvent,
  prev: number | null,
): AlarmDiagnosis | null {
  const p = param.toLowerCase();

  if (p.includes('temp') || p.includes('thermal')) {
    return ALARM_RULES[0].build(param, val, unit, prev);
  }
  if (p.includes('pressure') || p.includes('press')) {
    return ALARM_RULES[3].build(param, val, unit, prev);
  }
  if ((p.includes('rf') && p.includes('power')) || p.includes('rf_power')) {
    return ALARM_RULES[2].build(param, val, unit, prev);
  }
  if (p.includes('gas') || p.includes('flow')) {
    return ALARM_RULES[5].build(param, val, unit, prev);
  }

  // Sentinel / invalid value heuristic
  const numVal = parseFloat(val);
  if (!isNaN(numVal) && (numVal <= 0 || numVal >= 9990)) {
    return {
      severity: 'alarm',
      icon: 'alert',
      badge: 'INVALID READING',
      headline: `The ${param} sensor returned a value that looks like an error code, not a real measurement.`,
      problem: `The recorded value (${val}${unit ? ' ' + unit : ''}) is a sentinel — a special number used to indicate "no data", "sensor disconnected", or "hardware error", rather than an actual measurement. The alarm fired because the control system received this value and could not continue.`,
      risk: `If the sensor is disconnected or failed, the control system has no feedback for this parameter and cannot maintain the process. The step must not continue without valid sensor data.`,
      steps: [
        'Check sensor wiring and connector for the affected channel.',
        'Verify sensor is powered and within its operating range.',
        'Check DAQ/I/O module configuration for the correct channel address.',
        'Replace sensor if wiring is intact but reading remains invalid.',
      ],
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Main diagnosis function
// ---------------------------------------------------------------------------

function diagnoseAlarm(
  event: ParsedEvent,
  prevReadings: ParsedEvent[],
): AlarmDiagnosis {
  const code = (event.alarm_code ?? '').toUpperCase();
  const param = event.parameter ?? '';
  const val = event.value ?? '';
  const unit = event.unit ?? '';

  // Get the last reading for this parameter before the alarm
  const prevEvent = [...prevReadings].reverse().find(e => e.parameter === param);
  const prevNum = prevEvent ? parseFloat(prevEvent.value) : null;
  const prev = prevNum !== null && !isNaN(prevNum) ? prevNum : null;

  // 1. Try to match alarm code against rule table
  for (const rule of ALARM_RULES) {
    if (rule.pattern.test(code)) {
      return rule.build(param, val, unit, prev);
    }
  }

  // 2. Try matching parameter name part of alarm code (e.g. "ALM_TEMP_HIGH_003")
  for (const rule of ALARM_RULES) {
    if (rule.pattern.test(param)) {
      return rule.build(param, val, unit, prev);
    }
  }

  // 3. Infer from parameter name
  const inferred = inferFromParamName(param, val, unit, event, prev);
  if (inferred) return inferred;

  // 4. Use message field if available
  const msgBased = event.message?.trim();

  return {
    severity: (event.severity === 'critical' || event.severity === 'alarm') ? event.severity : 'alarm',
    icon: 'alert',
    badge: code || 'ALARM',
    headline: msgBased
      ? msgBased
      : `An alarm condition was detected on ${param || event.tool_id}.`,
    problem: msgBased
      ? `The system logged: "${msgBased}". This alarm was raised with severity "${event.severity}" on tool ${event.tool_id}, chamber ${event.chamber_id}.`
      : `Parameter "${param}" triggered an alarm${val ? ` at value ${val}${unit ? ' ' + unit : ''}` : ''}. The exact reason requires comparing against the recipe specification to determine which limit was breached.`,
    risk: `Review the process recipe limits for this parameter. Operating outside specification — even briefly — can affect wafer yield and repeatability.`,
    steps: [
      'Compare the alarm value against the recipe specification limits.',
      'Review the event timeline for earlier warnings that preceded this alarm.',
      'Check if this alarm has occurred before on this tool — consult the run history.',
      'Engage process engineering if the root cause is not immediately obvious.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Trend analysis
// ---------------------------------------------------------------------------

function analyzeTrend(
  alarmParam: string,
  beforeEvents: ParsedEvent[],
): { direction: 'rising' | 'falling' | 'stable' | 'none'; label: string; detail: string } {
  const readings = beforeEvents
    .filter(e => e.parameter === alarmParam)
    .map(e => ({ val: parseFloat(e.value), unit: e.unit ?? '' }))
    .filter(r => !isNaN(r.val));

  if (readings.length < 2) {
    return { direction: 'none', label: '', detail: 'Not enough prior readings to establish a trend.' };
  }

  const first = readings[0];
  const last = readings[readings.length - 1];
  const delta = last.val - first.val;
  const range = Math.max(...readings.map(r => r.val)) - Math.min(...readings.map(r => r.val));

  if (range < 0.01) {
    return {
      direction: 'stable',
      label: 'Stable before alarm',
      detail: `${alarmParam} held steady at ~${last.val.toFixed(2)}${last.unit ? ' ' + last.unit : ''} across ${readings.length} readings — the alarm triggered as a sudden event, not gradual drift.`,
    };
  }

  const isRising = delta > 0;
  const direction = isRising ? 'rising' : 'falling';
  const pctStr = first.val !== 0 ? ` (${isRising ? '+' : ''}${((delta / first.val) * 100).toFixed(1)}%)` : '';

  return {
    direction,
    label: isRising ? 'Rising trend leading up to alarm' : 'Falling trend leading up to alarm',
    detail: `${alarmParam} moved from ${first.val.toFixed(2)}${first.unit ? ' ' + first.unit : ''} → ${last.val.toFixed(2)}${last.unit ? ' ' + last.unit : ''}${pctStr} over ${readings.length} readings before the alarm fired. This suggests a ${isRising ? 'gradually worsening condition' : 'declining / degrading condition'} rather than a sudden fault.`,
  };
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function DiagIcon({ icon, className }: { icon: AlarmDiagnosis['icon']; className?: string }) {
  const cls = className ?? 'w-5 h-5';
  switch (icon) {
    case 'thermometer': return <Thermometer className={cls} />;
    case 'zap':         return <Zap className={cls} />;
    case 'wind':        return <Wind className={cls} />;
    case 'gauge':       return <Gauge className={cls} />;
    case 'activity':    return <Activity className={cls} />;
    case 'shield':      return <ShieldAlert className={cls} />;
    default:            return <TriangleAlert className={cls} />;
  }
}

function TrendIcon({ direction }: { direction: 'rising' | 'falling' | 'stable' | 'none' }) {
  if (direction === 'rising')  return <TrendingUp className="w-3.5 h-3.5 text-destructive" />;
  if (direction === 'falling') return <TrendingDown className="w-3.5 h-3.5 text-blue-400" />;
  return <Minus className="w-3.5 h-3.5 text-muted-foreground" />;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function AlarmInvestigation({ events }: AlarmInvestigationProps) {
  const [selectedAlarm, setSelectedAlarm] = useState<number | null>(null);

  const alarms = useMemo(() => {
    return events
      .map((e, idx) => ({ event: e, index: idx }))
      .filter(({ event }) =>
        event.severity === 'alarm' ||
        event.severity === 'critical' ||
        event.event_type === 'alarm'
      );
  }, [events]);

  const investigation = useMemo(() => {
    if (selectedAlarm === null) return null;
    const alarmEntry = alarms[selectedAlarm];
    if (!alarmEntry) return null;

    const { event, index } = alarmEntry;
    const contextRange = 8;
    const startIdx = Math.max(0, index - contextRange);
    const endIdx = Math.min(events.length - 1, index + contextRange);
    const contextEvents = events.slice(startIdx, endIdx + 1).map((e, i) => ({
      event: e,
      isAlarm: startIdx + i === index,
    }));

    const beforeEvents = events.slice(Math.max(0, index - 20), index);
    const paramsBefore: Record<string, { value: string; unit?: string }> = {};
    beforeEvents.forEach(e => { paramsBefore[e.parameter] = { value: e.value, unit: e.unit }; });

    const diagnosis = diagnoseAlarm(event, beforeEvents);
    const trend = analyzeTrend(event.parameter, beforeEvents);

    return { alarm: event, contextEvents, paramsBefore, diagnosis, trend };
  }, [selectedAlarm, alarms, events]);

  if (alarms.length === 0) {
    return (
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="glass rounded-xl p-8 text-center">
        <CheckCircle2 className="w-8 h-8 text-success mx-auto mb-3" />
        <p className="text-foreground font-medium">No Alarms Detected</p>
        <p className="text-sm text-muted-foreground mt-1">All events are within normal operational parameters.</p>
      </motion.div>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-4">
      <h3 className="text-sm font-medium text-foreground flex items-center gap-2">
        <AlertCircle className="w-4 h-4 text-destructive" />
        Alarm Investigation ({alarms.length} alarm{alarms.length > 1 ? 's' : ''})
      </h3>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* ── Alarm list ── */}
        <div className="glass rounded-xl p-3 space-y-1 max-h-[700px] overflow-y-auto">
          {alarms.map((a, i) => {
            const isCritical = a.event.severity === 'critical';
            return (
              <button
                key={i}
                onClick={() => setSelectedAlarm(i)}
                className={`w-full text-left p-3 rounded-lg text-xs transition-all ${
                  selectedAlarm === i
                    ? 'bg-destructive/15 border border-destructive/40'
                    : 'hover:bg-secondary/50 border border-transparent'
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className={`font-mono font-semibold ${isCritical ? 'text-red-400' : 'text-destructive'}`}>
                    {a.event.alarm_code || `ALARM_${i + 1}`}
                  </span>
                  <div className="flex items-center gap-1">
                    {isCritical && (
                      <span className="px-1 py-0.5 rounded text-[9px] bg-red-500/20 text-red-400 font-bold">CRIT</span>
                    )}
                    <ChevronRight className="w-3 h-3 text-muted-foreground" />
                  </div>
                </div>
                <p className="text-muted-foreground font-mono">{a.event.tool_id} · {a.event.chamber_id}</p>
                {a.event.parameter && (
                  <p className="text-muted-foreground mt-0.5">
                    {a.event.parameter} = <span className="text-foreground font-medium">{a.event.value}{a.event.unit || ''}</span>
                  </p>
                )}
                <div className="flex items-center gap-1 mt-1 text-[10px] text-muted-foreground">
                  <Clock className="w-2.5 h-2.5" />
                  {a.event.timestamp}
                </div>
              </button>
            );
          })}
        </div>

        {/* ── Investigation detail ── */}
        <div className="lg:col-span-2 space-y-4">
          <AnimatePresence mode="wait">
            {investigation ? (
              <motion.div
                key={selectedAlarm}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.18 }}
                className="space-y-3"
              >
                {/* ── Alarm header card ── */}
                <div className={`glass rounded-xl p-4 border ${
                  investigation.diagnosis.severity === 'critical'
                    ? 'border-red-500/30'
                    : 'border-destructive/25'
                }`}>
                  <div className="flex items-start gap-3 mb-4">
                    <div className={`p-2.5 rounded-lg shrink-0 ${
                      investigation.diagnosis.severity === 'critical' ? 'bg-red-500/15' : 'bg-destructive/10'
                    }`}>
                      <DiagIcon
                        icon={investigation.diagnosis.icon}
                        className={`w-5 h-5 ${investigation.diagnosis.severity === 'critical' ? 'text-red-400' : 'text-destructive'}`}
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <span className="font-mono font-bold text-sm text-foreground">
                          {investigation.alarm.alarm_code || 'ALARM'}
                        </span>
                        <span className={`text-[10px] px-2 py-0.5 rounded font-bold tracking-wider ${
                          investigation.diagnosis.severity === 'critical'
                            ? 'bg-red-500/20 text-red-400'
                            : 'bg-destructive/20 text-destructive'
                        }`}>
                          {investigation.diagnosis.badge}
                        </span>
                      </div>
                      <p className="text-sm text-foreground leading-snug">{investigation.diagnosis.headline}</p>
                    </div>
                  </div>

                  {/* Tool / chamber / recipe / step */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                    <div className="bg-background/50 rounded p-2">
                      <Cpu className="w-3 h-3 text-primary mb-1" />
                      <p className="text-muted-foreground">Tool</p>
                      <p className="font-mono text-foreground">{investigation.alarm.tool_id}</p>
                    </div>
                    <div className="bg-background/50 rounded p-2">
                      <Box className="w-3 h-3 text-warning mb-1" />
                      <p className="text-muted-foreground">Chamber</p>
                      <p className="font-mono text-foreground">{investigation.alarm.chamber_id}</p>
                    </div>
                    <div className="bg-background/50 rounded p-2">
                      <BookOpen className="w-3 h-3 text-success mb-1" />
                      <p className="text-muted-foreground">Recipe</p>
                      <p className="font-mono text-foreground truncate">{investigation.alarm.recipe_name}</p>
                    </div>
                    <div className="bg-background/50 rounded p-2">
                      <Layers className="w-3 h-3 text-info mb-1" />
                      <p className="text-muted-foreground">Step</p>
                      <p className="font-mono text-foreground">{investigation.alarm.recipe_step || 'N/A'}</p>
                    </div>
                  </div>
                </div>

                {/* ── Explanation card ── */}
                <div className="glass rounded-xl overflow-hidden">
                  {/* What is wrong */}
                  <div className="p-4 border-b border-border/60">
                    <p className="text-[10px] font-bold text-destructive uppercase tracking-widest mb-2 flex items-center gap-1.5">
                      <AlertTriangle className="w-3 h-3" /> What is wrong
                    </p>
                    <p className="text-sm text-foreground leading-relaxed">{investigation.diagnosis.problem}</p>
                  </div>

                  {/* Why it matters */}
                  <div className="p-4 border-b border-border/60 bg-orange-500/5">
                    <p className="text-[10px] font-bold text-orange-400 uppercase tracking-widest mb-2">
                      Why it matters
                    </p>
                    <p className="text-sm text-foreground leading-relaxed">{investigation.diagnosis.risk}</p>
                  </div>

                  {/* Trend if present */}
                  {investigation.trend.direction !== 'none' && (
                    <div className="p-4 border-b border-border/60">
                      <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest mb-2 flex items-center gap-1.5">
                        <TrendIcon direction={investigation.trend.direction} />
                        {investigation.trend.label}
                      </p>
                      <p className="text-sm text-foreground leading-relaxed">{investigation.trend.detail}</p>
                    </div>
                  )}

                  {/* System message if present */}
                  {investigation.alarm.message && (
                    <div className="p-4 border-b border-border/60 bg-secondary/30">
                      <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest mb-2 flex items-center gap-1.5">
                        <Info className="w-3 h-3" /> Raw system message
                      </p>
                      <p className="text-xs font-mono text-muted-foreground break-all">{investigation.alarm.message}</p>
                    </div>
                  )}

                  {/* What to do */}
                  <div className="p-4 bg-success/5">
                    <p className="text-[10px] font-bold text-success uppercase tracking-widest mb-3">
                      What to do
                    </p>
                    <ol className="space-y-1.5">
                      {investigation.diagnosis.steps.map((step, i) => (
                        <li key={i} className="flex items-start gap-2 text-sm text-foreground">
                          <span className="shrink-0 w-5 h-5 rounded-full bg-success/20 text-success text-[10px] font-bold flex items-center justify-center mt-0.5">
                            {i + 1}
                          </span>
                          {step}
                        </li>
                      ))}
                    </ol>
                  </div>
                </div>

                {/* ── Parameters before alarm ── */}
                {Object.keys(investigation.paramsBefore).length > 0 && (
                  <div className="glass rounded-xl p-4">
                    <h4 className="text-xs font-medium text-muted-foreground mb-3">Parameters Before Alarm</h4>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {Object.entries(investigation.paramsBefore).map(([param, v]) => {
                        const isAlarmParam = param === investigation.alarm.parameter;
                        return (
                          <div
                            key={param}
                            className={`rounded p-2 text-xs ${isAlarmParam ? 'bg-destructive/10 border border-destructive/25' : 'bg-background/50'}`}
                          >
                            <p className={isAlarmParam ? 'text-destructive' : 'text-muted-foreground'}>{param}</p>
                            <p className="font-mono text-foreground font-medium">{v.value}{v.unit ? ` ${v.unit}` : ''}</p>
                            {isAlarmParam && <p className="text-[9px] text-destructive mt-0.5">← alarm parameter</p>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* ── Event timeline ── */}
                <div className="glass rounded-xl p-4">
                  <h4 className="text-xs font-medium text-muted-foreground mb-3">Event Timeline</h4>
                  <div className="space-y-0">
                    {investigation.contextEvents.map((ctx, i) => {
                      const e = ctx.event;
                      const isSev = e.severity === 'alarm' || e.severity === 'warning' || e.severity === 'critical';
                      return (
                        <div
                          key={i}
                          className={`flex items-start gap-3 py-2 px-2 text-xs rounded ${
                            ctx.isAlarm ? 'bg-destructive/10 border border-destructive/30' :
                            isSev ? 'bg-warning/5' : ''
                          }`}
                        >
                          <div className="flex flex-col items-center min-w-0">
                            <div className={`w-2 h-2 rounded-full mt-1 ${
                              ctx.isAlarm ? 'bg-destructive' :
                              e.severity === 'critical' ? 'bg-red-400' :
                              e.severity === 'warning' ? 'bg-warning' : 'bg-muted-foreground/30'
                            }`} />
                            {i < investigation.contextEvents.length - 1 && (
                              <div className="w-px h-4 bg-border mt-0.5" />
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-mono text-muted-foreground whitespace-nowrap">
                                {e.timestamp.split('T')[1]?.slice(0, 8) || e.timestamp.slice(-8)}
                              </span>
                              {ctx.isAlarm && (
                                <span className="px-1.5 py-0.5 rounded bg-destructive/20 text-destructive font-semibold text-[10px]">ALARM</span>
                              )}
                              {!ctx.isAlarm && e.severity === 'warning' && (
                                <span className="px-1.5 py-0.5 rounded bg-warning/20 text-warning font-semibold text-[10px]">WARN</span>
                              )}
                              {!ctx.isAlarm && e.severity === 'critical' && (
                                <span className="px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 font-semibold text-[10px]">CRIT</span>
                              )}
                            </div>
                            <p className="text-foreground mt-0.5">
                              {e.parameter} = {e.value}{e.unit || ''}
                              <span className="text-muted-foreground ml-2">{e.tool_id}</span>
                            </p>
                            {e.message && (
                              <p className="text-muted-foreground font-mono text-[10px] mt-0.5 truncate" title={e.message}>
                                {e.message}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="empty"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="glass rounded-xl p-10 text-center"
              >
                <AlertTriangle className="w-8 h-8 text-muted-foreground/30 mx-auto mb-3" />
                <p className="text-muted-foreground text-sm font-medium">Select an alarm to investigate</p>
                <p className="text-xs text-muted-foreground/60 mt-1 max-w-xs mx-auto">
                  Click any alarm on the left to see a plain-English explanation of what went wrong and what to do.
                </p>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </motion.div>
  );
}
