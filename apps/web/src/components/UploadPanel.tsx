import { useRef, useState, type DragEvent } from "react";
import { uploadFile } from "../api";
import type { Job } from "../types";

const ACCEPT = "application/pdf,image/png,image/jpeg";
const ALLOWED = new Set(ACCEPT.split(","));

interface Upload {
  name: string;
  progress: number;
  error?: string;
}

export function UploadPanel({ onUploaded }: { onUploaded: (job: Job) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);

  async function send(files: FileList | null) {
    if (!files) return;
    for (const file of Array.from(files)) {
      if (!ALLOWED.has(file.type)) {
        setUploads((u) => [{ name: file.name, progress: 0, error: "Choose a PDF, PNG or JPG." }, ...u]);
        continue;
      }
      setUploads((u) => [{ name: file.name, progress: 0 }, ...u]);
      const update = (patch: Partial<Upload>) =>
        setUploads((u) => u.map((x) => (x.name === file.name ? { ...x, ...patch } : x)));
      try {
        const job = await uploadFile(file, (progress) => update({ progress }));
        update({ progress: 1 });
        onUploaded(job);
        setTimeout(() => setUploads((u) => u.filter((x) => x.name !== file.name || x.error)), 1500);
      } catch (e) {
        update({ error: e instanceof Error ? e.message : "Upload failed" });
      }
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void send(e.dataTransfer.files);
  }

  return (
    <section className="intake" aria-labelledby="intake-title">
      <h2 id="intake-title" className="intake__title">
        Add files
      </h2>
      <div
        className={`dropzone${dragging ? " dropzone--active" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <p className="dropzone__lead">Drop a PDF, PNG or JPG here</p>
        <button className="button button--primary" onClick={() => input.current?.click()}>
          Choose files
        </button>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            void send(e.target.files);
            e.target.value = "";
          }}
        />
      </div>
      <p className="intake__note">
        Images get a 256 px thumbnail. PDFs get page count and document details. Up to 10 MB each.
      </p>

      {uploads.length > 0 && (
        <ul className="uploads">
          {uploads.map((u) => (
            <li key={u.name} className="uploads__item">
              <span className="uploads__name">{u.name}</span>
              {u.error ? (
                <span className="uploads__error">{u.error}</span>
              ) : (
                <progress max={1} value={u.progress} aria-label={`Uploading ${u.name}`} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
