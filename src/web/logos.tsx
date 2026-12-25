import { FolderGit2, ImagePlus, X } from "lucide-react";
import { useRef, useState } from "react";
import type { State } from "../shared/model";
import { Dropdown } from "./dropdown";
import { api, errorText } from "./ui";

async function renderLogo(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const context = canvas.getContext("2d");
  if (!context || !image.width || !image.height) throw new Error("Choose another image");
  const scale = Math.min(128 / image.width, 128 / image.height);
  const w = image.width * scale,
    h = image.height * scale;
  context.drawImage(image, (128 - w) / 2, (128 - h) / 2, w, h);
  return canvas.toDataURL("image/png");
}
export function LogoPicker({
  data,
  value,
  change,
  project,
}: {
  data: State;
  value?: string | null;
  change: (v: string | null) => void;
  project?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [images, setImages] = useState<{ file: string; image: string }[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sources = data.projects.filter((p) => p.path && (!project || p.key === project));
  const [key, setKey] = useState(project ?? sources[0]?.key);
  async function fetchImages() {
    setBusy(true);
    setImages([]);
    setError("");
    try {
      const result = await api<typeof images>(data.workspace, "logos", { key });
      setImages(result);
      if (!result.length) setError("No logo, icon or favicon found in the current commit.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function choose(src: string) {
    try {
      change(await renderLogo(src));
      setError("");
      setImages([]);
    } catch {
      setError("The image could not be decoded. Try PNG, JPEG, WebP or SVG.");
    }
  }
  return (
    <div className="logo-picker">
      <div className="logo-line">
        {value ? (
          <img alt="Logo preview" className="logo-preview" src={value} />
        ) : (
          <div className="logo-preview">
            <ImagePlus size={20} />
          </div>
        )}
        <input
          ref={input}
          type="file"
          aria-label="Logo file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon"
          hidden
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            e.target.value = "";
            if (file.size > 5 * 1024 * 1024) {
              setError("Choose an image smaller than 5 MB");
              return;
            }
            const url = URL.createObjectURL(file);
            try {
              await choose(url);
            } finally {
              URL.revokeObjectURL(url);
            }
          }}
        />
        <button type="button" className="control" onClick={() => input.current?.click()}>
          <ImagePlus />
          Upload logo
        </button>
        {sources.length > 0 && (
          <button type="button" className="control" disabled={busy} onClick={fetchImages}>
            <FolderGit2 />
            {busy ? "Looking…" : "Fetch from Git"}
          </button>
        )}
        {value && (
          <button type="button" className="icon" aria-label="Remove logo" onClick={() => change(null)}>
            <X />
          </button>
        )}
      </div>
      {!project && sources.length > 0 && (
        <Dropdown
          aria-label="Logo repository"
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            setImages([]);
          }}
        >
          {sources.map((p) => (
            <option key={p.key} value={p.key}>
              {p.name}
            </option>
          ))}
        </Dropdown>
      )}
      {images.length > 0 && (
        <div className="logo-options">
          {images.map((r) => (
            <button
              type="button"
              key={r.file}
              title={r.file}
              aria-label={r.file}
              onClick={() => choose(r.image)}
            >
              <img alt="" src={r.image} />
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
