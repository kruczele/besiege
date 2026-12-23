import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Images, X } from "lucide-react";
import type { Gallery } from "../../shared/types.js";

export function GalleryChip({ gallery }: { gallery: Gallery }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="pr-chip gallery-chip" title={`Gallery: ${gallery.title}`} onClick={() => setOpen(true)}>
        <Images size={12} />
        {gallery.title}
        <span className="pr-chip-number">{gallery.images.length}</span>
      </button>
      {open && createPortal(<GalleryViewer gallery={gallery} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function GalleryViewer({ gallery, onClose }: { gallery: Gallery; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [position, setPosition] = useState(0);
  const count = gallery.images.length;
  const index = Math.min(position, count - 1);
  const image = gallery.images[index];
  const step = (by: number) => setPosition((index + by + count) % count);

  useEffect(() => dialog.current?.showModal(), []);

  return (
    <dialog
      ref={dialog}
      className="gallery-viewer"
      aria-label={gallery.title}
      onClose={onClose}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") step(-1);
        else if (e.key === "ArrowRight") step(1);
        // The app's own shortcuts would act on the panes behind this.
        if (e.key !== "Escape") e.stopPropagation();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <header>
        <strong>{gallery.title}</strong>
        <span className="gallery-viewer-meta">
          {index + 1} / {count} · {gallery.hostId}
        </span>
        <button aria-label="Close" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <div className="gallery-viewer-stage">
        {count > 1 && (
          <button aria-label="Previous image" onClick={() => step(-1)}>
            <ChevronLeft size={20} />
          </button>
        )}
        <GalleryPicture key={image.sha256} gallery={gallery} image={image} />
        {count > 1 && (
          <button aria-label="Next image" onClick={() => step(1)}>
            <ChevronRight size={20} />
          </button>
        )}
      </div>
      <footer>{image.caption ?? image.name}</footer>
    </dialog>
  );
}

function GalleryPicture({ gallery, image }: { gallery: Gallery; image: Gallery["images"][number] }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);

  return (
    <div className="gallery-viewer-picture">
      {state === "failed" ? (
        <p className="status status-down">
          Couldn't load {image.name}. {gallery.hostId} may be offline.{" "}
          <button
            onClick={() => {
              setAttempt((a) => a + 1);
              setState("loading");
            }}
          >
            Retry
          </button>
        </p>
      ) : (
        <>
          {state === "loading" && <p className="status status-pending">Loading…</p>}
          <img
            src={`${window.api.galleryImageUrl(gallery.slug, image.name, image.sha256)}&attempt=${attempt}`}
            alt={image.caption ?? image.name}
            hidden={state !== "loaded"}
            onLoad={() => setState("loaded")}
            onError={() => setState("failed")}
          />
        </>
      )}
    </div>
  );
}
