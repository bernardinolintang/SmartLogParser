const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8001';

export interface RunSummaryResponse {
  [key: string]: unknown;
}

export interface RunResponse {
  run_id: string;
  filename: string;
  source_format: string;
  uploaded_at?: string;
  status: string;
  is_golden: boolean;
  total_events: number;
  alarm_count: number;
  warning_count: number;
}

export interface StreamAppendResponse {
  run_id: string;
  new_events: number;
  duplicates_dropped?: number;
  total_events: number;
  alarm_count?: number;
  warning_count?: number;
}

export interface GoldenCompareResponse {
  baseline_run_id: string;
  current_run_id: string;
  comparisons: unknown[];
  drift_count: number;
}

export interface AnomalyResult {
  parameter: string;
  timestamp: string;
  value: number | string;
  z_score: number;
  type: 'z_score' | 'rolling_drift' | 'alarm_cascade' | 'timestamp_gap' | 'timestamp_reversal' | 'corrupt_field' | 'missing_field';
  severity: 'alarm' | 'warning';
  description: string;
  mean: number;
  std: number;
  event_index?: number;
}

export interface AnomalyResponse {
  run_id: string;
  anomaly_count: number;
  z_score_anomalies: number;
  drift_anomalies: number;
  alarm_cascade_anomalies?: number;
  timestamp_gap_anomalies?: number;
  timestamp_reversal_anomalies?: number;
  corrupt_field_anomalies?: number;
  missing_field_anomalies?: number;
  parameters_with_anomalies: string[];
  total_readings_analysed: number;
  anomalies: AnomalyResult[];
}

async function fetchJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const res = await fetch(input, init);
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(detail || `Request failed: ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export async function uploadLogToBackend(
  file: File,
  opts?: { storeToElastic?: boolean },
): Promise<unknown> {
  const form = new FormData();
  form.append('file', file);

  const store = opts?.storeToElastic ?? true;
  const qs = `store_to_elastic=${store ? 'true' : 'false'}`;
  return fetchJson<unknown>(`${API_BASE}/api/parse?${qs}`, {
    method: 'POST',
    body: form,
  });
}

export async function uploadLogContent(content: string, filename: string): Promise<unknown> {
  const blob = new Blob([content], { type: 'text/plain' });
  const file = new File([blob], filename);
  return uploadLogToBackend(file);
}

export async function fetchRuns(): Promise<RunResponse[]> {
  return fetchJson<RunResponse[]>(`${API_BASE}/api/runs`);
}

export async function fetchRunEvents(runId: string, params?: Record<string, string>): Promise<unknown[]> {
  const qs = params ? '?' + new URLSearchParams(params).toString() : '';
  return fetchJson<unknown[]>(`${API_BASE}/api/runs/${runId}/events${qs}`);
}

export async function fetchRunSummary(runId: string): Promise<RunSummaryResponse> {
  return fetchJson<RunSummaryResponse>(`${API_BASE}/api/runs/${runId}/summary`);
}

export async function fetchTimeseries(runId: string, parameter?: string): Promise<unknown[]> {
  const qs = parameter ? `?parameter=${parameter}` : '';
  return fetchJson<unknown[]>(`${API_BASE}/api/runs/${runId}/timeseries${qs}`);
}

export async function markGoldenRun(runId: string): Promise<RunSummaryResponse> {
  return fetchJson<RunSummaryResponse>(`${API_BASE}/api/runs/${runId}/mark-golden`, { method: 'POST' });
}

export async function fetchRunAnomalies(runId: string): Promise<AnomalyResponse> {
  return fetchJson<AnomalyResponse>(`${API_BASE}/api/runs/${runId}/anomalies`);
}

export async function compareGoldenRuns(baselineId: string, currentId: string): Promise<GoldenCompareResponse> {
  return fetchJson<GoldenCompareResponse>(
    `${API_BASE}/api/golden/compare?baseline_run_id=${baselineId}&current_run_id=${currentId}`
  );
}

export async function streamStart(toolId: string): Promise<{ run_id: string }> {
  return fetchJson<{ run_id: string }>(`${API_BASE}/api/stream/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool_id: toolId }),
  });
}

export async function streamAppend(runId: string, lines: string): Promise<StreamAppendResponse> {
  return fetchJson<StreamAppendResponse>(`${API_BASE}/api/stream/append`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ run_id: runId, lines }),
  });
}

export async function streamFinish(runId: string): Promise<unknown> {
  return fetchJson<unknown>(`${API_BASE}/api/stream/finish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ run_id: runId }),
  });
}

export function isBackendAvailable(): Promise<boolean> {
  return fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(2000) })
    .then(res => res.ok)
    .catch(() => false);
}

export interface CompareAnalysisResponse {
  analysis: string;
  flagged_count: number;
  ok_count: number;
  missing_count: number;
}

export interface CompareParamPayload {
  parameter: string;
  avgA: number | null;
  avgB: number | null;
  diff: number | null;
  minA?: number | null;
  maxA?: number | null;
  minB?: number | null;
  maxB?: number | null;
  unit?: string;
}

const GROQ_API_KEY = import.meta.env.VITE_GROQ_API_KEY as string | undefined;
const GROQ_MODEL = (import.meta.env.VITE_GROQ_MODEL as string | undefined) ?? 'llama-3.3-70b-versatile';
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

async function callGroqDirect(systemPrompt: string, userPrompt: string): Promise<string> {
  if (!GROQ_API_KEY) throw new Error('VITE_GROQ_API_KEY not set');
  const res = await fetch(GROQ_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
      max_tokens: 600,
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Groq API error ${res.status}: ${detail}`);
  }
  const data = await res.json() as { choices: { message: { content: string } }[] };
  return data.choices[0].message.content.trim();
}

export async function analyzeComparison(
  nameA: string,
  nameB: string,
  comparisons: CompareParamPayload[],
): Promise<CompareAnalysisResponse> {
  // Try backend first; if unavailable, call Groq directly from the browser.
  try {
    return await fetchJson<CompareAnalysisResponse>(`${API_BASE}/api/compare/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nameA, nameB, comparisons }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // Backend unavailable — fall back to direct Groq call
    const flagged = comparisons.filter(c => c.diff !== null && Math.abs(c.diff!) > 10);
    const ok = comparisons.filter(c => c.diff !== null && Math.abs(c.diff!) <= 10);
    const missing = comparisons.filter(c => c.diff === null);

    const rows = [...comparisons]
      .sort((a, b) => Math.abs(b.diff ?? 0) - Math.abs(a.diff ?? 0))
      .slice(0, 20)
      .map(c => {
        const aStr = c.avgA !== null ? c.avgA!.toFixed(3) : 'N/A';
        const bStr = c.avgB !== null ? c.avgB!.toFixed(3) : 'N/A';
        const dStr = c.diff !== null ? `${c.diff! > 0 ? '+' : ''}${c.diff!.toFixed(1)}%` : 'missing';
        const u = c.unit ? ` ${c.unit}` : '';
        return `  ${c.parameter}: A=${aStr}${u}, B=${bStr}${u}, Δ=${dStr}`;
      })
      .join('\n');

    const systemPrompt =
      'You are a semiconductor process engineer with deep expertise in fab equipment analysis. ' +
      'You analyze parameter comparison data between two equipment logs and provide actionable insights. ' +
      'Be concise, specific, and practical. Use engineering terminology appropriately. ' +
      'Focus on what matters for yield, reliability, and process control.';

    const userPrompt = `Analyze this cross-vendor equipment log comparison:

Log A: ${nameA}
Log B: ${nameB}

Parameter comparison (top deviations shown first):
${rows || '  (no numeric parameters)'}

Summary: ${flagged.length} parameters with >10% deviation, ${ok.length} within tolerance, ${missing.length} missing from one log.

Provide a structured analysis with these sections:
1. OVERALL VERDICT: Which log/tool shows better process stability and why (2-3 sentences)
2. KEY FINDINGS: 3-5 bullet points on the most significant parameter differences and what they indicate
3. RECOMMENDATION: Which tool/log should be preferred and under what conditions
4. RISK FLAGS: Any parameters that suggest process drift, calibration issues, or maintenance needs

Keep the total response under 350 words. Be direct and actionable.`;

    const analysis = await callGroqDirect(systemPrompt, userPrompt);
    return {
      analysis,
      flagged_count: flagged.length,
      ok_count: ok.length,
      missing_count: missing.length,
    };
  }
}
