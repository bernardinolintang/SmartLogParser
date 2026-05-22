import { useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import {
  Radio, Play, Square, AlertCircle, AlertTriangle,
  Server, MonitorSmartphone, Loader2, ExternalLink, Wifi, LayoutDashboard,
} from 'lucide-react';
import { useStreaming } from '@/contexts/StreamingContext';

interface Props {
  /** Called when the user clicks "Open in Dashboard" with the streaming run_id */
  onLoadRun?: (runId: string) => void;
}

export default function StreamingMonitor({ onLoadRun }: Props) {
  const {
    streaming,
    streamEvents,
    speed,
    setSpeed,
    mode,
    isSimulation,
    setIsSimulation,
    backendRunId,
    lastCompletedRunId,
    totalServerEvents,
    alarmCount,
    warningCount,
    startStream,
    stopStream,
  } = useStreaming();
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-load dashboard when stream stops and a real backend run was completed
  const prevStreamingRef = useRef(streaming);
  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = streaming;
    if (wasStreaming && !streaming && lastCompletedRunId && onLoadRun) {
      // Small delay so the stop animation settles before navigating
      setTimeout(() => onLoadRun(lastCompletedRunId), 600);
    }
  }, [streaming, lastCompletedRunId, onLoadRun]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [streamEvents]);

  const canUseLive = mode === 'backend';

  function handleStart() {
    startStream({ speed, isSimulation: isSimulation || !canUseLive });
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-4">

      {/* ── Header row ────────────────────────────────────────────── */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h3 className="text-sm font-medium text-foreground flex items-center gap-2">
          <Radio className={`w-4 h-4 ${streaming ? 'text-destructive animate-pulse' : 'text-primary'}`} />
          Real-Time Streaming
          {streaming && (
            <span className="px-2 py-0.5 rounded-full bg-destructive/20 text-destructive text-[10px] font-bold animate-pulse">
              LIVE
            </span>
          )}
        </h3>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Simulation toggle — only meaningful when backend is available */}
          <div className={`flex items-center gap-2 px-2 py-1 rounded-lg border text-[10px] font-medium transition-colors ${
            !canUseLive ? 'border-border/50 text-muted-foreground/50 cursor-not-allowed' : 'border-border text-foreground'
          }`}>
            <label htmlFor="sim-toggle" className="flex items-center gap-1.5 cursor-pointer select-none">
              {isSimulation || !canUseLive
                ? <MonitorSmartphone className="w-3 h-3 text-warning" />
                : <Wifi className="w-3 h-3 text-success" />}
              {isSimulation || !canUseLive ? 'Simulation' : 'Live'}
            </label>
            <input
              id="sim-toggle"
              type="checkbox"
              checked={!isSimulation}
              disabled={!canUseLive || streaming}
              onChange={e => setIsSimulation(!e.target.checked)}
              className="w-3 h-3 accent-primary cursor-pointer"
              title={!canUseLive ? 'Backend not connected — simulation only' : 'Toggle between simulation and live mode'}
            />
          </div>

          {/* Speed selector */}
          <select
            value={speed}
            onChange={e => setSpeed(Number(e.target.value))}
            disabled={streaming}
            className="bg-background border border-border rounded-lg px-2 py-1 text-xs text-foreground disabled:opacity-50"
          >
            <option value={2000}>0.5×</option>
            <option value={1000}>1×</option>
            <option value={500}>2×</option>
            <option value={200}>5×</option>
          </select>

          {/* Start / Stop */}
          <button
            onClick={streaming ? stopStream : handleStart}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
              streaming
                ? 'bg-destructive text-destructive-foreground'
                : 'bg-primary text-primary-foreground'
            }`}
          >
            {streaming ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {streaming ? 'Stop' : 'Start'}
          </button>
        </div>
      </div>

      {/* ── Mode explanation banner ────────────────────────────────── */}
      {!streaming && (
        <div className={`text-[11px] px-3 py-2 rounded-lg border ${
          !canUseLive
            ? 'border-warning/30 bg-warning/5 text-warning'
            : isSimulation
              ? 'border-warning/30 bg-warning/5 text-warning'
              : 'border-success/30 bg-success/5 text-success'
        }`}>
          {!canUseLive
            ? 'No backend — only simulation available. Press Start to see fake log data for demo purposes.'
            : isSimulation
              ? 'Simulation mode: pressing Start generates fake log lines (ETCH_TOOL_01, DEP_TOOL_01, EUV_SCAN_01) for demo. Toggle "Live" to wait for real tool data instead.'
              : 'Live mode: pressing Start opens a session and waits for real fab equipment to push logs. Nothing appears until a real tool sends data.'}
        </div>
      )}

      {/* ── Stats bar ─────────────────────────────────────────────── */}
      <div className="flex gap-3 flex-wrap items-center">
        <div className="glass rounded-lg px-3 py-2 text-xs flex items-center gap-2">
          <span className="text-muted-foreground">Events:</span>
          <span className="font-mono text-foreground font-bold">
            {mode === 'backend' && totalServerEvents > 0 ? totalServerEvents : streamEvents.length}
          </span>
        </div>
        <div className="glass rounded-lg px-3 py-2 text-xs flex items-center gap-2">
          <AlertCircle className="w-3 h-3 text-destructive" />
          <span className="font-mono text-destructive font-bold">{alarmCount}</span>
        </div>
        <div className="glass rounded-lg px-3 py-2 text-xs flex items-center gap-2">
          <AlertTriangle className="w-3 h-3 text-warning" />
          <span className="font-mono text-warning font-bold">{warningCount}</span>
        </div>
        {backendRunId && (
          <div className="glass rounded-lg px-3 py-2 text-xs flex items-center gap-2">
            <Server className="w-3 h-3 text-success" />
            <span className="text-muted-foreground">Run:</span>
            <span className="font-mono text-primary font-bold">{backendRunId}</span>
          </div>
        )}
        {/* Open in Dashboard — visible while streaming and after stop */}
        {(backendRunId || lastCompletedRunId) && onLoadRun && (
          <button
            onClick={() => onLoadRun((backendRunId ?? lastCompletedRunId)!)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-success/15 text-success border border-success/30 hover:bg-success/25 transition-colors"
            title="Load this streaming run into the Overview, Data, and Analytics tabs"
          >
            {streaming ? <ExternalLink className="w-3 h-3" /> : <LayoutDashboard className="w-3 h-3" />}
            {streaming ? 'Open in Dashboard' : 'View Parsed Results'}
          </button>
        )}
      </div>

      {/* ── Log stream feed ───────────────────────────────────────── */}
      <div
        ref={scrollRef}
        className="glass rounded-xl overflow-hidden max-h-[500px] overflow-y-auto font-mono text-xs"
      >
        {streamEvents.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            {streaming && !isSimulation && canUseLive ? (
              <>
                <Loader2 className="w-6 h-6 text-primary animate-spin mx-auto" />
                <p className="text-muted-foreground">Waiting for real fab equipment to push logs…</p>
                <p className="text-[10px] text-muted-foreground">
                  Session open: <span className="font-mono text-primary">{backendRunId}</span>
                </p>
                <p className="text-[10px] text-muted-foreground">
                  Use the API instructions below to send data from your tool.
                </p>
              </>
            ) : streaming ? (
              <>
                <Loader2 className="w-4 h-4 text-primary animate-spin mx-auto" />
                <p className="text-muted-foreground text-xs">Generating simulation events…</p>
              </>
            ) : (
              <p className="text-muted-foreground">Press Start to begin streaming</p>
            )}
          </div>
        ) : (
          <div className="divide-y divide-border/30">
            {streamEvents.map((e, i) => (
              <div
                key={i}
                className={`px-3 py-1.5 flex items-center gap-3 ${
                  e.severity === 'alarm' || e.severity === 'critical' ? 'bg-destructive/5' :
                  e.severity === 'warning' ? 'bg-warning/5' : ''
                } ${i === streamEvents.length - 1 ? 'animate-pulse-glow' : ''}`}
              >
                <span className="text-muted-foreground whitespace-nowrap w-20">
                  {e.timestamp.split('T')[1]?.slice(0, 12) || ''}
                </span>
                <span className={`w-2 h-2 rounded-full flex-shrink-0 ${
                  e.severity === 'alarm' || e.severity === 'critical' ? 'bg-destructive' :
                  e.severity === 'warning' ? 'bg-warning' : 'bg-success'
                }`} />
                <span className="text-primary w-28 truncate">{e.tool_id}</span>
                <span className="text-muted-foreground w-12">{e.chamber_id}</span>
                <span className="text-foreground flex-1 truncate">
                  {e.parameter}={e.value}{e.unit || ''}
                </span>
                {e.alarm_code && (
                  <span className="text-destructive font-semibold">{e.alarm_code}</span>
                )}
                {e.parse_status && e.parse_status !== 'ok' && (
                  <span className="text-warning text-[10px]">{e.parse_status}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </motion.div>
  );
}
