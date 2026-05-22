import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isBackendAvailable, streamAppend, streamFinish, streamStart } from "@/lib/api";
import { toast } from "@/hooks/use-toast";

const API_BASE = import.meta.env.VITE_API_URL || "http://localhost:8001";

export interface StreamEvent {
  timestamp: string;
  tool_id: string;
  chamber_id: string;
  parameter: string;
  value: string;
  unit?: string;
  severity: string;
  alarm_code?: string;
  parse_status?: string;
}

type StreamMode = "checking" | "backend" | "simulation";

type StartOptions = {
  speed?: number;
  isSimulation?: boolean;
};

type StreamingContextValue = {
  streaming: boolean;
  streamEvents: StreamEvent[];
  speed: number;
  mode: StreamMode;
  isSimulation: boolean;
  setIsSimulation: (v: boolean) => void;
  backendRunId: string | null;
  lastCompletedRunId: string | null;
  totalServerEvents: number;
  serverAlarms: number;
  serverWarnings: number;
  localAlarms: number;
  localWarnings: number;
  alarmCount: number;
  warningCount: number;
  startStream: (opts?: StartOptions) => Promise<void>;
  stopStream: () => Promise<void>;
  setSpeed: (ms: number) => void;
};

const StreamingContext = createContext<StreamingContextValue | null>(null);

// ── Fake data generator (simulation only) ────────────────────────────────────
function generateLine(): { event: StreamEvent; raw: string } {
  const tools = ["ETCH_TOOL_01", "DEP_TOOL_01", "EUV_SCAN_01"];
  const chambers = ["CH_A", "CH_B"];
  const params = ["temperature", "pressure", "rf_power", "gas_flow"];
  const ranges: Record<string, { base: number; v: number; unit: string }> = {
    temperature: { base: 120, v: 30, unit: "C" },
    pressure: { base: 1.0, v: 0.5, unit: "Torr" },
    rf_power: { base: 500, v: 50, unit: "W" },
    gas_flow: { base: 300, v: 80, unit: "sccm" },
  };
  const tool = tools[Math.floor(Math.random() * tools.length)];
  const ch = chambers[Math.floor(Math.random() * chambers.length)];
  const param = params[Math.floor(Math.random() * params.length)];
  const r = ranges[param];
  const val = (r.base + (Math.random() - 0.5) * r.v * 2).toFixed(2);
  const isAlarm = Math.random() < 0.05;
  const isWarning = !isAlarm && Math.random() < 0.1;
  const sev = isAlarm ? "alarm" : isWarning ? "warning" : "info";
  const ts = new Date().toISOString();
  const alarmCode = isAlarm ? `ALM_${param.toUpperCase()}_OOR` : undefined;
  const raw = `${ts},${tool},${ch},PARAMETER_READING,${param},${val},${r.unit},${alarmCode || ""},${sev},`;
  return {
    event: { timestamp: ts, tool_id: tool, chamber_id: ch, parameter: param, value: val, unit: r.unit, severity: sev, alarm_code: alarmCode },
    raw,
  };
}

// ── Fetch parsed events for a streaming run from the backend ─────────────────
async function fetchBackendEvents(runId: string): Promise<StreamEvent[]> {
  try {
    const res = await fetch(`${API_BASE}/api/runs/${runId}/events`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const rows: Record<string, unknown>[] = await res.json();
    return rows.map(r => ({
      timestamp: String(r.timestamp ?? ""),
      tool_id: String(r.tool_id ?? ""),
      chamber_id: String(r.chamber_id ?? ""),
      parameter: String(r.parameter ?? ""),
      value: String(r.value ?? ""),
      unit: r.unit ? String(r.unit) : undefined,
      severity: String(r.severity ?? "info"),
      alarm_code: r.alarm_code ? String(r.alarm_code) : undefined,
      parse_status: r.parse_status ? String(r.parse_status) : undefined,
    }));
  } catch {
    return [];
  }
}

export function StreamingProvider({ children }: { children: React.ReactNode }) {
  const [streaming, setStreaming] = useState(false);
  const [streamEvents, setStreamEvents] = useState<StreamEvent[]>([]);
  const [speed, setSpeed] = useState(1000);
  const [mode, setMode] = useState<StreamMode>("checking");
  const [isSimulation, setIsSimulation] = useState(true);
  const [backendRunId, setBackendRunId] = useState<string | null>(null);
  // Keeps the last run ID even after the stream stops so the UI can still navigate
  const [lastCompletedRunId, setLastCompletedRunId] = useState<string | null>(null);
  const [totalServerEvents, setTotalServerEvents] = useState(0);
  const [serverAlarms, setServerAlarms] = useState(0);
  const [serverWarnings, setServerWarnings] = useState(0);

  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const batchLinesRef = useRef<string[]>([]);
  const backendRunIdRef = useRef<string | null>(null);
  const modeRef = useRef<StreamMode>("checking");
  const seenEventCountRef = useRef(0);

  useEffect(() => {
    isBackendAvailable().then((ok) => {
      setMode(ok ? "backend" : "simulation");
      // Default to simulation when no backend; live mode only when backend available
      if (!ok) setIsSimulation(true);
    });
  }, []);

  useEffect(() => { modeRef.current = mode; }, [mode]);
  useEffect(() => { backendRunIdRef.current = backendRunId; }, [backendRunId]);

  const clearTimers = useCallback(() => {
    if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null; }
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
  }, []);

  const stopStream = useCallback(async () => {
    if (!streaming) return;
    setStreaming(false);
    clearTimers();

    const runId = backendRunIdRef.current;
    const currentMode = modeRef.current;
    if (runId && currentMode === "backend") {
      try { await streamFinish(runId); } catch { /* best effort */ }
      // Remember this run ID even after clearing the active session
      setLastCompletedRunId(runId);
    }
    setBackendRunId(null);
    seenEventCountRef.current = 0;

    toast({
      title: "Streaming finished",
      description: runId ? `Run ${runId} saved. Click "Open in Dashboard" to view parsed results.` : "Simulation stopped.",
    });
  }, [clearTimers, streaming]);

  const startStream = useCallback(
    async (opts?: StartOptions) => {
      const nextSpeed = opts?.speed ?? speed;
      const useSimulation = opts?.isSimulation ?? isSimulation;

      setSpeed(nextSpeed);
      setStreaming(true);
      setStreamEvents([]);
      setTotalServerEvents(0);
      setServerAlarms(0);
      setServerWarnings(0);
      setLastCompletedRunId(null); // clear previous run when starting fresh
      batchLinesRef.current = [];
      seenEventCountRef.current = 0;

      let runId: string | null = null;
      if (modeRef.current === "backend") {
        try {
          const res = await streamStart("STREAM_TOOL");
          runId = res.run_id;
          setBackendRunId(runId);
        } catch {
          setMode("simulation");
        }
      }

      clearTimers();

      if (useSimulation || modeRef.current !== "backend") {
        // ── SIMULATION MODE: generate fake lines and optionally push to backend ─
        intervalRef.current = setInterval(async () => {
          const { event, raw } = generateLine();
          setStreamEvents((prev) => [...prev, event].slice(-200));

          if (runId) {
            batchLinesRef.current.push(raw);
            if (batchLinesRef.current.length >= 3) {
              const header = "timestamp,tool_id,chamber_id,event_type,parameter,value,unit,alarm_code,severity,message";
              const payload = [header, ...batchLinesRef.current.splice(0)].join("\n");
              try {
                const resp = await streamAppend(runId, payload);
                setTotalServerEvents(resp.total_events);
                if (resp.alarm_count !== undefined) setServerAlarms(resp.alarm_count);
                if (resp.warning_count !== undefined) setServerWarnings(resp.warning_count);
              } catch { /* batch dropped */ }
            }
          }
        }, nextSpeed);
      } else {
        // ── LIVE MODE: wait for real tool to push; poll backend for parsed events ─
        // Poll every 3 seconds and show the backend's PARSED events in the monitor
        pollRef.current = setInterval(async () => {
          const currentRunId = backendRunIdRef.current;
          if (!currentRunId) return;
          try {
            // fetch run summary for counts
            const summaryRes = await fetch(`${API_BASE}/api/runs/${currentRunId}/summary`, {
              signal: AbortSignal.timeout(4000),
            });
            if (summaryRes.ok) {
              const s: Record<string, unknown> = await summaryRes.json();
              const total = Number(s.total_events ?? 0);
              setTotalServerEvents(total);
              setServerAlarms(Number(s.alarm_count ?? 0));
              setServerWarnings(Number(s.warning_count ?? 0));

              // Only fetch events when new ones have arrived
              if (total > seenEventCountRef.current) {
                const events = await fetchBackendEvents(currentRunId);
                if (events.length > 0) {
                  setStreamEvents(events.slice(-200));
                  seenEventCountRef.current = events.length;
                }
              }
            }
          } catch { /* poll failed, retry next tick */ }
        }, 3000);
      }
    },
    [clearTimers, speed, isSimulation],
  );

  useEffect(() => { return () => { clearTimers(); }; }, [clearTimers]);

  const localAlarms = useMemo(
    () => streamEvents.filter((e) => e.severity === "alarm" || e.severity === "critical").length,
    [streamEvents],
  );
  const localWarnings = useMemo(() => streamEvents.filter((e) => e.severity === "warning").length, [streamEvents]);
  const alarmCount = mode === "backend" && serverAlarms > 0 ? serverAlarms : localAlarms;
  const warningCount = mode === "backend" && serverWarnings > 0 ? serverWarnings : localWarnings;

  const value: StreamingContextValue = useMemo(
    () => ({
      streaming, streamEvents, speed, mode, isSimulation, setIsSimulation,
      backendRunId, lastCompletedRunId, totalServerEvents, serverAlarms, serverWarnings,
      localAlarms, localWarnings, alarmCount, warningCount,
      startStream, stopStream, setSpeed,
    }),
    [
      streaming, streamEvents, speed, mode, isSimulation,
      backendRunId, lastCompletedRunId, totalServerEvents, serverAlarms, serverWarnings,
      localAlarms, localWarnings, alarmCount, warningCount,
      startStream, stopStream,
    ],
  );

  return <StreamingContext.Provider value={value}>{children}</StreamingContext.Provider>;
}

export function useStreaming() {
  const ctx = useContext(StreamingContext);
  if (!ctx) throw new Error("useStreaming must be used within StreamingProvider");
  return ctx;
}
