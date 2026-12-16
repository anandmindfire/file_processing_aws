import { useMemo } from "react";
import { JobRow } from "./components/JobRow";
import { UploadPanel } from "./components/UploadPanel";
import { useJobs } from "./useJobs";
import type { Job } from "./types";

export function App() {
  const { jobs, error, loaded, setJobs } = useJobs();

  const upsert = (job: Job) =>
    setJobs((current) => [job, ...current.filter((j) => j.jobId !== job.jobId)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));

  const counts = useMemo(() => {
    const active = jobs.filter((j) => j.status === "PENDING" || j.status === "PROCESSING").length;
    const failed = jobs.filter((j) => j.status === "FAILED").length;
    return { active, failed };
  }, [jobs]);

  return (
    <div className="page">
      <header className="masthead">
        <h1 className="masthead__title">Intake desk</h1>
        <p className="masthead__summary" aria-live="polite">
          {counts.active > 0 ? `${counts.active} in progress` : "Nothing in progress"}
          {counts.failed > 0 ? `, ${counts.failed} need attention` : ""}
        </p>
      </header>

      <main className="layout">
        <UploadPanel onUploaded={upsert} />

        <section className="ledger" aria-labelledby="ledger-title">
          <h2 id="ledger-title" className="ledger__title">
            Recent files
          </h2>
          {error && (
            <p className="banner" role="alert">
              Can't reach the API: {error}. The list refreshes on its own when it's back.
            </p>
          )}
          {loaded && jobs.length === 0 && !error ? (
            <p className="empty">Files you add show up here with their progress. Start with one on the left.</p>
          ) : (
            <ul className="jobs">
              {jobs.map((job) => (
                <JobRow key={job.jobId} job={job} onChanged={upsert} />
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
