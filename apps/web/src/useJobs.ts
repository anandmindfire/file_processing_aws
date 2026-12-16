import { useCallback, useEffect, useRef, useState } from "react";
import { listJobs } from "./api";
import type { Job } from "./types";

const POLL_MS = 2500;

/** Polls GET /api/jobs. Pauses while the tab is hidden to save requests. */
export function useJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      setJobs(await listJobs());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load jobs");
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      if (document.visibilityState === "visible") await refresh();
      if (!cancelled) timer.current = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer.current);
    };
  }, [refresh]);

  return { jobs, error, loaded, refresh, setJobs };
}
