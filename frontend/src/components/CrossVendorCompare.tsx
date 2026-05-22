import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  GitCompare, Upload, ArrowLeftRight, Sparkles, Loader2, AlertTriangle,
  CheckCircle2, ChevronDown, ChevronUp, Info, TrendingUp, Shield,
  Lightbulb, Trophy, RefreshCw, X
} from 'lucide-react';
import { parseLog, getSampleLogs } from '@/lib/logParser';
import type { ParseResult } from '@/lib/logParser';
import { analyzeComparison, isBackendAvailable } from '@/lib/api';
import type { CompareAnalysisResponse } from '@/lib/api';

// ---------- Purpose banner ----------

function PurposeBanner() {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <div className="rounded-xl border border-primary/20 bg-primary/5 overflow-hidden">
      <button
        onClick={() => setCollapsed(c => !c)}
        className="w-full flex items-start gap-3 p-4 text-left hover:bg-primary/10 transition-colors"
      >
        <GitCompare className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-primary">What is Cross-Vendor Comparison?</p>
          {!collapsed && (
            <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
              Compare parameter logs from two different equipment tools — whether they're from different vendors,
              different process chambers, or different time periods.
            </p>
          )}
        </div>
        {collapsed
          ? <ChevronDown className="w-4 h-4 text-muted-foreground flex-shrink-0 mt-0.5" />
          : <ChevronUp className="w-4 h-4 text-muted-foreground flex-shrink-0 mt-0.5" />
        }
      </button>

      <AnimatePresence initial={false}>
        {!collapsed && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="px-4 pb-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
                {[
                  {
                    icon: <TrendingUp className="w-3.5 h-3.5 text-primary" />,
                    title: 'Identify Drift',
                    desc: 'Spot which tool is drifting out of spec by comparing averages and ranges side-by-side.',
                  },
                  {
                    icon: <Shield className="w-3.5 h-3.5 text-success" />,
                    title: 'Vendor Benchmarking',
                    desc: 'Evaluate competing vendor equipment on identical process parameters before procurement.',
                  },
                  {
                    icon: <Lightbulb className="w-3.5 h-3.5 text-warning" />,
                    title: 'AI Recommendation',
                    desc: 'Get an LLM-powered analysis of which tool performs better and what to watch out for.',
                  },
                ].map(item => (
                  <div key={item.title} className="flex items-start gap-2 rounded-lg bg-secondary/30 px-3 py-2">
                    <span className="flex-shrink-0 mt-0.5">{item.icon}</span>
                    <div>
                      <p className="font-semibold text-foreground">{item.title}</p>
                      <p className="text-muted-foreground mt-0.5 leading-relaxed">{item.desc}</p>
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap gap-4 text-[10px] text-muted-foreground border-t border-border/50 pt-3">
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-muted-foreground/30 inline-block" /> Δ ≤ 10% — within tolerance</span>
                <span className="flex items-center gap-1 text-warning"><span className="w-2 h-2 rounded-full bg-warning inline-block" /> 10–20% — notable deviation</span>
                <span className="flex items-center gap-1 text-destructive"><span className="w-2 h-2 rounded-full bg-destructive inline-block" /> &gt;20% — critical deviation</span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ---------- Parse analysis text into sections ----------

interface AnalysisSections {
  verdict: string;
  findings: string[];
  recommendation: string;
  risks: string[];
  raw: string;
}

function parseAnalysisText(text: string): AnalysisSections {
  const sections: AnalysisSections = { verdict: '', findings: [], recommendation: '', risks: [], raw: text };

  const lines = text.split('\n');
  let current: 'verdict' | 'findings' | 'recommendation' | 'risks' | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const lower = trimmed.toLowerCase();
    if (lower.includes('overall verdict') || lower.includes('1.')) {
      current = 'verdict';
      continue;
    }
    if (lower.includes('key finding') || lower.includes('2.')) {
      current = 'findings';
      continue;
    }
    if (lower.includes('recommendation') || lower.includes('3.')) {
      current = 'recommendation';
      continue;
    }
    if (lower.includes('risk') || lower.includes('4.')) {
      current = 'risks';
      continue;
    }

    if (current === 'verdict' && !sections.verdict) {
      sections.verdict = trimmed.replace(/^[-*•]\s*/, '');
    } else if (current === 'findings') {
      if (trimmed.startsWith('-') || trimmed.startsWith('•') || trimmed.startsWith('*') || /^\d+\./.test(trimmed)) {
        sections.findings.push(trimmed.replace(/^[-•*\d.]\s*/, '').trim());
      } else if (!sections.verdict && sections.findings.length === 0) {
        sections.verdict += ' ' + trimmed;
      }
    } else if (current === 'recommendation' && !sections.recommendation) {
      sections.recommendation = trimmed.replace(/^[-*•]\s*/, '');
    } else if (current === 'risks') {
      if (trimmed.startsWith('-') || trimmed.startsWith('•') || trimmed.startsWith('*') || /^\d+\./.test(trimmed)) {
        sections.risks.push(trimmed.replace(/^[-•*\d.]\s*/, '').trim());
      }
    }
  }

  return sections;
}

// ---------- LLM Analysis Card ----------

interface LLMAnalysisCardProps {
  analysis: CompareAnalysisResponse;
  nameA: string;
  nameB: string;
  onRegenerate: () => void;
  regenerating: boolean;
}

function LLMAnalysisCard({ analysis, nameA, nameB, onRegenerate, regenerating }: LLMAnalysisCardProps) {
  const parsed = useMemo(() => parseAnalysisText(analysis.analysis), [analysis.analysis]);
  const [showRaw, setShowRaw] = useState(false);

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      className="rounded-xl border border-violet-500/20 bg-violet-500/5 overflow-hidden"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-violet-500/15">
        <div className="flex items-center gap-2">
          <div className="p-1 rounded-md bg-violet-500/20">
            <Sparkles className="w-3.5 h-3.5 text-violet-400" />
          </div>
          <div>
            <p className="text-xs font-semibold text-violet-300">AI Analysis</p>
            <p className="text-[10px] text-muted-foreground">
              {analysis.flagged_count} flagged · {analysis.ok_count} OK · {analysis.missing_count} missing
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowRaw(r => !r)}
            className="text-[10px] text-muted-foreground hover:text-foreground transition-colors"
          >
            {showRaw ? 'Structured view' : 'Raw text'}
          </button>
          <button
            onClick={onRegenerate}
            disabled={regenerating}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-violet-500/15 text-violet-300 text-[10px] hover:bg-violet-500/25 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${regenerating ? 'animate-spin' : ''}`} />
            Regenerate
          </button>
        </div>
      </div>

      <div className="p-4 space-y-4">
        {showRaw ? (
          <pre className="text-[11px] text-muted-foreground whitespace-pre-wrap leading-relaxed font-mono">
            {analysis.analysis}
          </pre>
        ) : (
          <>
            {/* Overall Verdict */}
            {parsed.verdict && (
              <div className="flex items-start gap-3 rounded-lg bg-violet-500/10 border border-violet-500/15 p-3">
                <Trophy className="w-4 h-4 text-violet-400 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="text-[10px] font-bold text-violet-300 uppercase tracking-wider mb-1">Overall Verdict</p>
                  <p className="text-xs text-foreground leading-relaxed">{parsed.verdict}</p>
                </div>
              </div>
            )}

            {/* Two-column layout for findings + recommendation */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* Key Findings */}
              {parsed.findings.length > 0 && (
                <div className="rounded-lg bg-secondary/30 border border-border/50 p-3 space-y-2">
                  <p className="text-[10px] font-bold text-foreground uppercase tracking-wider flex items-center gap-1.5">
                    <TrendingUp className="w-3 h-3 text-primary" /> Key Findings
                  </p>
                  <ul className="space-y-1.5">
                    {parsed.findings.map((f, i) => (
                      <li key={i} className="flex items-start gap-1.5 text-xs text-muted-foreground">
                        <CheckCircle2 className="w-3 h-3 text-primary flex-shrink-0 mt-0.5" />
                        <span className="leading-relaxed">{f}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Recommendation */}
              {parsed.recommendation && (
                <div className="rounded-lg bg-success/5 border border-success/20 p-3 space-y-2">
                  <p className="text-[10px] font-bold text-success uppercase tracking-wider flex items-center gap-1.5">
                    <Lightbulb className="w-3 h-3 text-success" /> Recommendation
                  </p>
                  <p className="text-xs text-muted-foreground leading-relaxed">{parsed.recommendation}</p>
                  <div className="flex gap-2 pt-1 text-[10px]">
                    <span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary font-medium">A: {nameA.split('.')[0].replace(/_/g, ' ')}</span>
                    <span className="px-2 py-0.5 rounded-full bg-success/10 text-success font-medium">B: {nameB.split('.')[0].replace(/_/g, ' ')}</span>
                  </div>
                </div>
              )}
            </div>

            {/* Risk Flags */}
            {parsed.risks.length > 0 && (
              <div className="rounded-lg bg-destructive/5 border border-destructive/20 p-3 space-y-2">
                <p className="text-[10px] font-bold text-destructive uppercase tracking-wider flex items-center gap-1.5">
                  <AlertTriangle className="w-3 h-3 text-destructive" /> Risk Flags
                </p>
                <ul className="space-y-1.5">
                  {parsed.risks.map((r, i) => (
                    <li key={i} className="flex items-start gap-1.5 text-xs text-muted-foreground">
                      <AlertTriangle className="w-3 h-3 text-destructive flex-shrink-0 mt-0.5" />
                      <span className="leading-relaxed">{r}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Fallback: if parsing produced nothing useful, show raw */}
            {!parsed.verdict && parsed.findings.length === 0 && !parsed.recommendation && parsed.risks.length === 0 && (
              <pre className="text-[11px] text-muted-foreground whitespace-pre-wrap leading-relaxed">
                {analysis.analysis}
              </pre>
            )}
          </>
        )}
      </div>
    </motion.div>
  );
}

// ---------- Main component ----------

export default function CrossVendorCompare() {
  const [logA, setLogA] = useState<{ result: ParseResult; name: string } | null>(null);
  const [logB, setLogB] = useState<{ result: ParseResult; name: string } | null>(null);
  const [analysis, setAnalysis] = useState<CompareAnalysisResponse | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [backendAvailable, setBackendAvailable] = useState<boolean | null>(null);
  const analysisRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    isBackendAvailable().then(setBackendAvailable);
  }, []);

  const loadSample = useCallback((key: string, slot: 'A' | 'B') => {
    const samples = getSampleLogs();
    const result = parseLog(samples[key]);
    if (slot === 'A') setLogA({ result, name: key });
    else setLogB({ result, name: key });
    setAnalysis(null);
    setAnalysisError(null);
  }, []);

  const handleFile = useCallback((file: File, slot: 'A' | 'B') => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result as string;
      const result = parseLog(content);
      if (slot === 'A') setLogA({ result, name: file.name });
      else setLogB({ result, name: file.name });
      setAnalysis(null);
      setAnalysisError(null);
    };
    reader.readAsText(file);
  }, []);

  const comparison = useMemo(() => {
    if (!logA || !logB) return null;

    const paramsA: Record<string, { values: number[]; unit?: string }> = {};
    const paramsB: Record<string, { values: number[]; unit?: string }> = {};

    logA.result.events.forEach(e => {
      const v = parseFloat(e.value);
      if (!isNaN(v)) {
        if (!paramsA[e.parameter]) paramsA[e.parameter] = { values: [], unit: e.unit };
        paramsA[e.parameter].values.push(v);
      }
    });
    logB.result.events.forEach(e => {
      const v = parseFloat(e.value);
      if (!isNaN(v)) {
        if (!paramsB[e.parameter]) paramsB[e.parameter] = { values: [], unit: e.unit };
        paramsB[e.parameter].values.push(v);
      }
    });

    const allParams = [...new Set([...Object.keys(paramsA), ...Object.keys(paramsB)])].sort();

    return allParams.map(param => {
      const a = paramsA[param];
      const b = paramsB[param];
      const avgA = a ? a.values.reduce((s, v) => s + v, 0) / a.values.length : null;
      const avgB = b ? b.values.reduce((s, v) => s + v, 0) / b.values.length : null;
      const diff = avgA !== null && avgB !== null ? ((avgB - avgA) / Math.abs(avgA || 1) * 100) : null;
      return {
        parameter: param,
        avgA, avgB, diff,
        minA: a ? Math.min(...a.values) : null,
        maxA: a ? Math.max(...a.values) : null,
        minB: b ? Math.min(...b.values) : null,
        maxB: b ? Math.max(...b.values) : null,
        unit: a?.unit || b?.unit || '',
      };
    });
  }, [logA, logB]);

  const triggerAnalysis = useCallback(async () => {
    if (!comparison || !logA || !logB) return;
    setAnalysisLoading(true);
    setAnalysisError(null);
    try {
      const result = await analyzeComparison(
        logA.name,
        logB.name,
        comparison.map(c => ({
          parameter: c.parameter,
          avgA: c.avgA,
          avgB: c.avgB,
          diff: c.diff,
          minA: c.minA,
          maxA: c.maxA,
          minB: c.minB,
          maxB: c.maxB,
          unit: c.unit,
        })),
      );
      setAnalysis(result);
      setTimeout(() => analysisRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    } catch (err) {
      setAnalysisError(err instanceof Error ? err.message : 'Analysis failed. Is the backend running?');
    } finally {
      setAnalysisLoading(false);
    }
  }, [comparison, logA, logB]);

  const sampleKeys = Object.keys(getSampleLogs());

  const SlotPicker = ({ slot, current, otherName }: { slot: 'A' | 'B'; current: { name: string } | null; otherName: string | null }) => (
    <div className="glass rounded-xl p-4 space-y-3 flex-1">
      <div className="flex items-center gap-2 mb-2">
        <span className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 ${
          slot === 'A' ? 'bg-primary text-primary-foreground' : 'bg-success text-success-foreground'
        }`}>
          {slot}
        </span>
        <div className="min-w-0">
          <p className="text-xs font-semibold text-foreground">
            {current ? current.name.split('.')[0].replace(/_/g, ' ') : `Log ${slot}`}
          </p>
          {current && (
            <p className="text-[10px] text-muted-foreground truncate font-mono">{current.name}</p>
          )}
        </div>
        {current && (
          <button
            onClick={() => { if (slot === 'A') setLogA(null); else setLogB(null); setAnalysis(null); }}
            className="ml-auto p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
          >
            <X className="w-3 h-3" />
          </button>
        )}
      </div>

      <label className="flex items-center justify-center h-14 rounded-lg border border-dashed border-border hover:border-primary/50 cursor-pointer transition-colors group">
        <input type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f, slot); }} />
        <div className="flex items-center gap-2 text-xs text-muted-foreground group-hover:text-primary transition-colors">
          <Upload className="w-3.5 h-3.5" /> Upload file
        </div>
      </label>

      <div>
        <p className="text-[9px] font-medium text-muted-foreground uppercase tracking-wider mb-1.5">Sample logs</p>
        <div className="flex flex-wrap gap-1.5">
          {sampleKeys.map(key => {
            const isSelected = current?.name === key;
            const takenByOther = otherName === key;
            return (
              <button
                key={key}
                onClick={() => !takenByOther && loadSample(key, slot)}
                disabled={takenByOther}
                title={takenByOther ? 'Already selected in the other slot' : undefined}
                className={`px-2 py-1 rounded text-[10px] transition-colors ${
                  isSelected
                    ? slot === 'A' ? 'bg-primary text-primary-foreground' : 'bg-success text-success-foreground'
                    : takenByOther
                    ? 'bg-secondary/30 text-muted-foreground/30 cursor-not-allowed line-through'
                    : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
                }`}
              >
                {key.split('.')[0].replace(/_/g, ' ')}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );

  const flaggedCount = comparison?.filter(r => r.diff !== null && Math.abs(r.diff) > 20).length ?? 0;
  const warnCount = comparison?.filter(r => r.diff !== null && Math.abs(r.diff) > 10 && Math.abs(r.diff) <= 20).length ?? 0;

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">

      {/* Purpose banner */}
      <PurposeBanner />

      {/* Log selectors */}
      <div className="flex flex-col sm:flex-row gap-4 items-stretch">
        <SlotPicker slot="A" current={logA} otherName={logB?.name ?? null} />
        <div className="flex items-center justify-center">
          <div className="flex flex-col items-center gap-1">
            <ArrowLeftRight className="w-5 h-5 text-muted-foreground" />
            {logA && logB && (
              <span className="text-[9px] text-muted-foreground">vs</span>
            )}
          </div>
        </div>
        <SlotPicker slot="B" current={logB} otherName={logA?.name ?? null} />
      </div>

      {/* Status hint */}
      {!logA && !logB && (
        <div className="flex items-start gap-2 px-4 py-3 rounded-lg bg-secondary/40 text-[11px] text-muted-foreground">
          <Info className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <span>Select a sample log or upload a file for each slot above, then scroll down to see the comparison table and AI analysis.</span>
        </div>
      )}

      {/* Comparison table */}
      <AnimatePresence>
        {comparison && (
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="space-y-4">
            <div className="glass rounded-xl overflow-hidden">
              {/* Table header with summary */}
              <div className="flex items-center justify-between flex-wrap gap-3 px-4 py-3 border-b border-border bg-card/60">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono text-primary font-semibold">{logA!.name.split('.')[0].replace(/_/g, ' ')}</span>
                  <ArrowLeftRight className="w-3 h-3" />
                  <span className="font-mono text-success font-semibold">{logB!.name.split('.')[0].replace(/_/g, ' ')}</span>
                </div>
                <div className="flex items-center gap-3 text-[10px]">
                  {flaggedCount > 0 && (
                    <span className="flex items-center gap-1 text-destructive font-semibold">
                      <AlertTriangle className="w-3 h-3" /> {flaggedCount} critical
                    </span>
                  )}
                  {warnCount > 0 && (
                    <span className="flex items-center gap-1 text-warning font-semibold">
                      <AlertTriangle className="w-3 h-3" /> {warnCount} warning
                    </span>
                  )}
                  <span className="text-muted-foreground">{comparison.length} parameters</span>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Parameter</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-primary uppercase tracking-wider">Log A (Avg)</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-success uppercase tracking-wider">Log B (Avg)</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground uppercase tracking-wider">Δ %</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground uppercase tracking-wider">Range A</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground uppercase tracking-wider">Range B</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.map((row, i) => (
                      <motion.tr
                        key={row.parameter}
                        initial={{ opacity: 0, x: -4 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: i * 0.02 }}
                        className={`border-b border-border/50 transition-colors ${
                          row.diff !== null && Math.abs(row.diff) > 20
                            ? 'bg-destructive/5 hover:bg-destructive/10'
                            : row.diff !== null && Math.abs(row.diff) > 10
                            ? 'bg-warning/5 hover:bg-warning/10'
                            : 'hover:bg-secondary/30'
                        }`}
                      >
                        <td className="px-4 py-2.5 text-xs font-mono text-foreground">{row.parameter}</td>
                        <td className="px-4 py-2.5 text-xs text-right font-mono text-primary">
                          {row.avgA !== null ? row.avgA.toFixed(2) : '—'}
                          {row.unit ? <span className="text-muted-foreground ml-0.5 text-[10px]">{row.unit}</span> : null}
                        </td>
                        <td className="px-4 py-2.5 text-xs text-right font-mono text-success">
                          {row.avgB !== null ? row.avgB.toFixed(2) : '—'}
                          {row.unit ? <span className="text-muted-foreground ml-0.5 text-[10px]">{row.unit}</span> : null}
                        </td>
                        <td className={`px-4 py-2.5 text-xs text-right font-mono font-semibold ${
                          row.diff === null ? 'text-muted-foreground' :
                          Math.abs(row.diff) > 20 ? 'text-destructive' :
                          Math.abs(row.diff) > 10 ? 'text-warning' : 'text-muted-foreground'
                        }`}>
                          {row.diff !== null ? `${row.diff > 0 ? '+' : ''}${row.diff.toFixed(1)}%` : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-xs text-right font-mono text-muted-foreground">
                          {row.minA !== null ? `${row.minA}–${row.maxA}` : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-xs text-right font-mono text-muted-foreground">
                          {row.minB !== null ? `${row.minB}–${row.maxB}` : '—'}
                        </td>
                      </motion.tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="px-4 py-3 border-t border-border flex items-center justify-between flex-wrap gap-2 text-xs text-muted-foreground">
                <span>{comparison.length} parameters compared · Δ &gt; 20% highlighted in red</span>
              </div>
            </div>

            {/* AI Analysis trigger */}
            <div ref={analysisRef} className="space-y-4">
              {!analysis && !analysisLoading && (
                <div className="rounded-xl border border-violet-500/20 bg-violet-500/5 p-4 flex flex-col sm:flex-row items-start sm:items-center gap-4">
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    <div className="p-1.5 rounded-lg bg-violet-500/20 flex-shrink-0">
                      <Sparkles className="w-4 h-4 text-violet-400" />
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-violet-300">AI-Powered Analysis</p>
                  <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                    Let Groq (llama-3.3-70b) interpret these results — it'll tell you which tool performs better,
                    highlight process risks, and give you a concrete recommendation.
                    {backendAvailable === false && (
                      <span className="text-violet-400 ml-1">Will call Groq directly from your browser.</span>
                    )}
                  </p>
                    </div>
                  </div>
                  <button
                    onClick={triggerAnalysis}
                    disabled={backendAvailable === false}
                    className="flex-shrink-0 flex items-center gap-2 px-4 py-2.5 rounded-lg bg-violet-600 text-white text-xs font-semibold hover:bg-violet-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Generate Analysis
                  </button>
                </div>
              )}

              {analysisLoading && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="rounded-xl border border-violet-500/20 bg-violet-500/5 p-6 flex flex-col items-center gap-3"
                >
                  <div className="relative">
                    <Loader2 className="w-7 h-7 text-violet-400 animate-spin" />
                    <Sparkles className="w-3.5 h-3.5 text-violet-300 absolute -top-0.5 -right-0.5" />
                  </div>
                  <p className="text-sm font-medium text-violet-300">Analyzing with Groq…</p>
                  <p className="text-[11px] text-muted-foreground text-center max-w-xs">
                    llama-3.3-70b is examining parameter deviations and generating a process engineering assessment.
                  </p>
                  <div className="flex gap-1 mt-1">
                    {[0, 1, 2].map(i => (
                      <motion.div
                        key={i}
                        className="w-1.5 h-1.5 rounded-full bg-violet-400"
                        animate={{ opacity: [0.3, 1, 0.3] }}
                        transition={{ duration: 1.2, delay: i * 0.2, repeat: Infinity }}
                      />
                    ))}
                  </div>
                </motion.div>
              )}

              {analysisError && (
                <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-4 flex items-start gap-3">
                  <AlertTriangle className="w-4 h-4 text-destructive flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-destructive">Analysis failed</p>
                    <p className="text-[11px] text-muted-foreground mt-1">{analysisError}</p>
                  </div>
                  <button
                    onClick={triggerAnalysis}
                    className="flex-shrink-0 flex items-center gap-1 px-2.5 py-1.5 text-[10px] rounded-lg bg-destructive/10 text-destructive hover:bg-destructive/20 transition-colors"
                  >
                    <RefreshCw className="w-3 h-3" /> Retry
                  </button>
                </div>
              )}

              {analysis && (
                <LLMAnalysisCard
                  analysis={analysis}
                  nameA={logA!.name}
                  nameB={logB!.name}
                  onRegenerate={triggerAnalysis}
                  regenerating={analysisLoading}
                />
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
