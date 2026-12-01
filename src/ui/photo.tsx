"use client";

import { useApp } from "@/client/app-context";
import { IconMask } from "./icons";
import { cx } from "./kit";

/** Photo or an honest placeholder when no photo / storage is configured yet. */
export function Photo({ url, alt, className }: { url: string | null | undefined; alt: string; className?: string }) {
  const { t } = useApp();
  if (!url) {
    return (
      <div className={cx("grid place-items-center bg-accent-soft text-accent", className)} role="img" aria-label={t("costume.noPhoto")}>
        <IconMask className="h-10 w-10 opacity-70" />
      </div>
    );
  }
  // A photo without background (approved by the owner) sits on the soft card colour of the theme.
  // eslint-disable-next-line @next/next/no-img-element -- external S3/CDN host configured at deploy time
  return <img src={url} alt={alt} loading="lazy" className={cx("bg-surface object-cover", className)} />;
}

export function Gallery({ photos, alt }: { photos: Array<{ id: string; url: string | null }>; alt: string }) {
  const { t } = useApp();
  if (photos.length === 0) {
    return (
      <div className="relative">
        <Photo url={null} alt={alt} className="aspect-[4/5] w-full rounded-3xl" />
        <p className="absolute inset-x-0 bottom-3 text-center text-xs text-accent">{t("costume.noPhoto")}</p>
      </div>
    );
  }
  // One photo: full width, nothing to scroll (owner 01.12.2026, D-080); more photos come later.
  if (photos.length === 1) {
    return (
      <div>
        <Photo url={photos[0]!.url} alt={alt} className="aspect-[4/5] w-full rounded-3xl" />
        <p className="mt-2 text-center text-xs text-hint">{t("costume.noMorePhotos")}</p>
      </div>
    );
  }
  return (
    <div className="no-scrollbar -mx-4 flex snap-x snap-mandatory gap-2 overflow-x-auto px-4">
      {photos.map((p) => (
        <Photo key={p.id} url={p.url} alt={alt} className="aspect-[4/5] w-[86%] shrink-0 snap-center rounded-3xl" />
      ))}
    </div>
  );
}
