import { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Radio, Server, MonitorSmartphone, Database, WifiOff,
  ChevronDown, ChevronUp, Code, Zap, AlertTriangle, CheckCircle2,
  Loader2, Link2, Terminal, Info,
} from 'lucide-react';
import StreamingMonitor from './StreamingMonitor';
import { useStreaming } from '@/contexts/StreamingContext';
import { isBackendAvailable } from '@/lib/api';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8001';

function StatusBadge({ ok, loading }: { ok: boolean | null; loading: boolean }) {
  if (loading) return (
    <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-secondary text-muted-foreground text-[11px] font-medium">
      <Loader2 className="w-3 h-3 animate-spin" /> Checking…
    </span>
  );
  if (ok) return (
    <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-success/15 text-success text-[11px] font-medium">
      <CheckCircle2 className="w-3 h-3" /> Connected
    </span>
  );
  return (
    <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-destructive/15 text-destructive text-[11px] font-medium">
      <WifiOff className="w-3 h-3" /> Not reachable
    </span>
  );
}

function CollapsibleSection({
  title, icon: Icon, children, defaultOpen = false,
}: {
  title: string; icon: React.ElementType; children: React.ReactNode; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border border-border/60 rounded-xl overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-2 px-4 py-3 bg-card/50 hover:bg-card/80 transition-colors text-left"
      >
        <Icon className="w-4 h-4 text-primary flex-shrink-0" />
        <span className="text-sm font-medium text-foreground flex-1">{title}</span>
        {open ? <ChevronUp className="w-4 h-4 text-muted-foreground" /> : <ChevronDown className="w-4 h-4 text-muted-foreground" />}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="px-4 pb-4 pt-2 bg-card/20 space-y-3">
              {children}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="bg-background border border-border rounded-lg px-4 py-3 text-xs font-mono text-foreground overflow-x-auto whitespace-pre">
      {children}
    </pre>
  );
}

interface Props {
  onLoadRun?: (runId: string) => void;
}

export default function StreamingPage({ onLoadRun }: Props) {
  const { mode } = useStreaming();
  const [backendOk, setBackendOk] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    isBackendAvailable().then(ok => {
      setBackendOk(ok);
      setChecking(false);
    });
  }, []);

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">

      {/* ── Page header ─────────────────────────────────────────── */}
      <div>
        <h2 className="text-lg font-semibold text-foreground flex items-center gap-2">
          <Radio className="w-5 h-5 text-primary animate-pulse" />
          Streaming Monitor
        </h2>
        <p className="text-xs text-muted-foreground mt-1">
          Two ways to get live fab data into Smart Log Parser — pick whichever matches your setup.
        </p>
      </div>

      {/* ── Connection status banner ─────────────────────────────── */}
      <div className={`flex flex-col sm:flex-row sm:items-center gap-3 p-4 rounded-xl border ${backendOk ? 'border-success/30 bg-success/5' : 'border-destructive/30 bg-destructive/5'}`}>
        <div className="flex items-center gap-3 flex-1">
          {backendOk
            ? <Server className="w-5 h-5 text-success flex-shrink-0" />
            : <WifiOff className="w-5 h-5 text-destructive flex-shrink-0" />}
          <div>
            <p className="text-sm font-semibold text-foreground">
              Backend server — <span className={backendOk ? 'text-success' : 'text-destructive'}>
                {checking ? 'checking…' : backendOk ? 'connected' : 'not reachable'}
              </span>
            </p>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              Connecting to: <span className="font-mono">{API_BASE}</span>
              {!backendOk && !checking && (
                <> &nbsp;·&nbsp; Real-time streaming is running in <span className="text-warning font-semibold">simulation mode</span> (fake data only)</>
              )}
            </p>
          </div>
        </div>
        <StatusBadge ok={backendOk} loading={checking} />
      </div>

      {/* ── What are these two methods ───────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="p-4 rounded-xl border border-primary/20 bg-card/40">
          <div className="flex items-center gap-2 mb-2">
            <div className="w-6 h-6 rounded-full bg-primary/15 flex items-center justify-center text-primary font-bold text-xs">1</div>
            <span className="text-sm font-semibold text-foreground">Sync from Fab Storage</span>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            A <strong className="text-foreground">one-time pull</strong>. You pick a Tool ID and click Sync — the system fetches all recent logs for that tool from your Elasticsearch database and parses them immediately.
          </p>
          <p className="text-[10px] text-muted-foreground mt-2 italic">Best for: reviewing what already happened on a tool in the last hour.</p>
        </div>
        <div className="p-4 rounded-xl border border-primary/20 bg-card/40">
          <div className="flex items-center gap-2 mb-2">
            <div className="w-6 h-6 rounded-full bg-primary/15 flex items-center justify-center text-primary font-bold text-xs">2</div>
            <span className="text-sm font-semibold text-foreground">Real-Time Streaming</span>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            A <strong className="text-foreground">continuous live feed</strong>. A script on the tool's computer (or your Kafka/Logstash pipeline) pushes log lines here every few seconds. You see events appear as they happen.
          </p>
          <p className="text-[10px] text-muted-foreground mt-2 italic">Best for: watching a recipe run in progress, catching alarms as they fire.</p>
        </div>
      </div>

      {/* ── METHOD 1: Elasticsearch Sync ────────────────────────── */}
      <div className="p-6 border border-border rounded-xl bg-card/40 space-y-4">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-primary/10">
            <Database className="w-5 h-5 text-primary" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-foreground">Method 1 — Sync from Fab Storage (Elasticsearch)</h3>
            </div>
            <p className="text-[11px] text-muted-foreground">Pulls last 60 minutes of logs for a tool from your Elasticsearch index.</p>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <input
            id="sync-tool-id"
            type="text"
            defaultValue="ETCH_01"
            placeholder="Tool ID (e.g. ETCH_01)"
            className="px-3 py-2 bg-background border border-border rounded-lg text-xs font-mono text-foreground focus:ring-1 focus:ring-primary outline-none w-40"
          />
          <button
            onClick={async () => {
              const btn = document.getElementById('sync-btn') as HTMLButtonElement;
              const statusEl = document.getElementById('sync-status');
              const input = document.getElementById('sync-tool-id') as HTMLInputElement;
              const toolId = input?.value?.trim() || 'ETCH_01';
              const apiBase = import.meta.env.VITE_API_URL || 'http://localhost:8001';
              if (btn) { btn.disabled = true; btn.innerText = 'Syncing…'; }
              if (statusEl) { statusEl.textContent = ''; statusEl.className = ''; }
              try {
                const res = await fetch(`${apiBase}/api/ingest/sync/${encodeURIComponent(toolId)}`, { method: 'POST' });
                const data: { status: string; first_run_id?: string; run_ids?: string[] } = await res.json();
                if (statusEl) {
                  statusEl.textContent = data.status + ' — loading dashboard…';
                  statusEl.className = 'text-xs text-success font-medium';
                }

                // Try to get the run_id from the response, or fall back to the most recent run
                let runId: string | null = data.first_run_id ?? null;
                if (!runId) {
                  // Fallback: fetch the most recently created run from the backend
                  try {
                    const runsRes = await fetch(`${apiBase}/api/runs?limit=1`);
                    if (runsRes.ok) {
                      const runs: { run_id: string }[] = await runsRes.json();
                      runId = runs[0]?.run_id ?? null;
                    }
                  } catch { /* ignore */ }
                }

                if (runId && onLoadRun) {
                  setTimeout(() => {
                    onLoadRun(runId!);
                    if (statusEl) statusEl.textContent = data.status;
                  }, 400);
                } else if (statusEl) {
                  statusEl.textContent = data.status + ' (no events found to display)';
                }
              } catch {
                if (statusEl) {
                  statusEl.textContent = 'Sync failed — check that the backend and Elasticsearch are running.';
                  statusEl.className = 'text-xs text-destructive font-medium';
                }
              } finally {
                if (btn) { btn.disabled = false; btn.innerText = 'Sync from Fab Storage'; }
              }
            }}
            id="sync-btn"
            className="px-6 py-2 bg-primary text-primary-foreground rounded-lg font-bold text-sm hover:opacity-90 transition-all shadow-glow-primary disabled:opacity-50"
          >
            Sync from Fab Storage
          </button>
        </div>
        <p id="sync-status" className="text-xs" />

        <CollapsibleSection title="How to connect your Elasticsearch" icon={Database}>
          <div className="space-y-3">
            <div className="flex gap-2 p-3 rounded-lg bg-warning/10 border border-warning/20">
              <AlertTriangle className="w-4 h-4 text-warning flex-shrink-0 mt-0.5" />
              <p className="text-xs text-warning leading-relaxed">
                Elasticsearch runs on the <strong>backend server</strong>, not in the browser. You configure it once on the machine that runs the Python backend. No app download needed.
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              On the machine running the backend, create (or edit) a file named <span className="font-mono bg-background border border-border px-1 rounded">.env</span> in the project root and add:
            </p>
            <CodeBlock>{`ELASTIC_URL=https://your-elasticsearch-host:9200
ELASTIC_USERNAME=elastic
ELASTIC_PASSWORD=your_password_here
ELASTIC_INDEX=fab-logs-2026`}</CodeBlock>
            <p className="text-xs text-muted-foreground">
              Then restart the backend server. If Elasticsearch is unreachable, the Sync button will still work — it falls back to simulation data automatically so you can still test the UI.
            </p>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Vercel deployment note:</strong> The Vercel URL (<span className="font-mono text-[10px]">smart-log-parser.vercel.app</span>) hosts the frontend only. To use real Elasticsearch, you need to deploy the Python backend separately (e.g. Railway, Render, or your own server) and set <span className="font-mono text-[10px]">VITE_API_URL</span> in Vercel's environment variables to point at it.
            </p>
          </div>
        </CollapsibleSection>
      </div>

      {/* ── METHOD 2: Real-Time Streaming ───────────────────────── */}
      <div className="p-6 border border-border rounded-xl bg-card/40 space-y-4">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-primary/10">
            <Zap className="w-5 h-5 text-primary" />
          </div>
          <div className="flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-bold text-foreground">Method 2 — Real-Time Live Streaming</h3>
              {mode === 'backend' ? (
                <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-success/15 text-success text-[10px] font-bold">
                  <Server className="w-3 h-3" /> Backend connected — events saved to database
                </span>
              ) : mode === 'simulation' ? (
                <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-warning/15 text-warning text-[10px] font-bold">
                  <MonitorSmartphone className="w-3 h-3" /> Simulation mode — demo data only, nothing saved
                </span>
              ) : null}
            </div>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              {mode === 'backend'
                ? 'Press Start — log lines are sent to the backend, parsed, and stored. Alarms and warnings update in real time.'
                : 'Backend not reachable. Press Start to see a demo with generated log lines (ETCH_TOOL_01, DEP_TOOL_01, EUV_SCAN_01). No real data is shown.'}
            </p>
          </div>
        </div>

        <StreamingMonitor onLoadRun={onLoadRun} />

        <CollapsibleSection title="How to connect a real fab tool to the live stream" icon={Link2}>
          <div className="space-y-4">
            <div className="flex gap-2 p-3 rounded-lg bg-info/10 border border-info/20">
              <Info className="w-4 h-4 text-info flex-shrink-0 mt-0.5" />
              <p className="text-xs text-info leading-relaxed">
                Any machine that can make an HTTP request can send logs here. Below are the three steps your equipment script needs to follow.
              </p>
            </div>

            <div>
              <p className="text-xs font-semibold text-foreground mb-1">Step 1 — Open a session</p>
              <CodeBlock>{`POST ${API_BASE}/api/stream/start
Content-Type: application/json

{ "tool_id": "ETCH_TOOL_03", "format_hint": "csv" }

→ Response: { "run_id": "STREAM_4F2A9C1B3E", "status": "streaming" }`}</CodeBlock>
            </div>

            <div>
              <p className="text-xs font-semibold text-foreground mb-1">Step 2 — Send log lines (repeat as often as needed)</p>
              <CodeBlock>{`POST ${API_BASE}/api/stream/append
Content-Type: application/json

{
  "run_id": "STREAM_4F2A9C1B3E",
  "lines": "2026-03-05T11:00:00,ETCH_TOOL_03,CH_A,temperature,120,C\\n2026-03-05T11:00:05,ETCH_TOOL_03,CH_A,pressure,2.5,Torr"
}

→ Response: { "new_events": 2, "alarm_count": 0, "warning_count": 0, "total_events": 2 }`}</CodeBlock>
            </div>

            <div>
              <p className="text-xs font-semibold text-foreground mb-1">Step 3 — Close the session when the run ends</p>
              <CodeBlock>{`POST ${API_BASE}/api/stream/finish
Content-Type: application/json

{ "run_id": "STREAM_4F2A9C1B3E" }

→ Response: { "status": "completed", "total_events": 120, "alarm_count": 2, "summary": { … } }`}</CodeBlock>
            </div>

            <CollapsibleSection title="Python script example (copy and run on the tool's PC)" icon={Terminal}>
              <CodeBlock>{`import requests, time

API = "${API_BASE}"

# Step 1: open session
r = requests.post(f"{API}/api/stream/start", json={"tool_id": "ETCH_TOOL_03"})
run_id = r.json()["run_id"]
print("Session opened:", run_id)

# Step 2: send log lines every 5 seconds
for i in range(10):
    line = f"2026-03-05T11:00:{i:02d},ETCH_TOOL_03,CH_A,temperature,{120+i},C"
    requests.post(f"{API}/api/stream/append", json={"run_id": run_id, "lines": line})
    print(f"Sent line {i+1}")
    time.sleep(5)

# Step 3: finish
r = requests.post(f"{API}/api/stream/finish", json={"run_id": run_id})
print("Run complete:", r.json()["total_events"], "events")`}</CodeBlock>
            </CollapsibleSection>

            <CollapsibleSection title="Already using Kafka or Logstash?" icon={Code}>
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground"><strong className="text-foreground">Kafka:</strong> Use the Kafka consume endpoint — no script needed:</p>
                <CodeBlock>{`POST ${API_BASE}/api/kafka/consume
{ "topic": "fab-tool-logs", "bootstrap_servers": "your-broker:9092" }`}</CodeBlock>
                <p className="text-xs text-muted-foreground"><strong className="text-foreground">Logstash:</strong> Add this output block to your Logstash pipeline config:</p>
                <CodeBlock>{`output {
  http {
    url         => "${API_BASE}/api/ingest/logstash"
    http_method => "post"
    format      => "json"
  }
}`}</CodeBlock>
                <p className="text-xs text-muted-foreground"><strong className="text-foreground">Splunk:</strong> Configure a Splunk Alert webhook pointing to:</p>
                <CodeBlock>{`POST ${API_BASE}/api/ingest/splunk-webhook`}</CodeBlock>
              </div>
            </CollapsibleSection>
          </div>
        </CollapsibleSection>
      </div>

    </motion.div>
  );
}
