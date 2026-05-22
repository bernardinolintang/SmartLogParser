import { useEffect, useState } from 'react';
import { fetchRunAnomalies, type AnomalyResponse } from '@/lib/api';
import { computeLocalAnomalies } from '@/components/AnomalyDetection';
import type { ParsedEvent } from '@/lib/logParser';

/** Single source of truth for anomaly counts — matches the Anomaly Detection tab. */
export function useRunAnomalies(runId: string | undefined, events: ParsedEvent[]) {
  const [data, setData] = useState<AnomalyResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [isLocal, setIsLocal] = useState(false);

  useEffect(() => {
    if (!runId && events.length === 0) {
      setData(null);
      setIsLocal(false);
      setLoading(false);
      return;
    }

    if (!runId) {
      setData(computeLocalAnomalies(events));
      setIsLocal(true);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    fetchRunAnomalies(runId)
      .then(result => {
        if (!cancelled) {
          setData(result);
          setIsLocal(false);
        }
      })
      .catch(() => {
        if (!cancelled && events.length > 0) {
          setData(computeLocalAnomalies(events));
          setIsLocal(true);
        } else if (!cancelled) {
          setData(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [runId, events]);

  return {
    data,
    loading,
    isLocal,
    anomalyCount: data?.anomaly_count ?? 0,
  };
}
