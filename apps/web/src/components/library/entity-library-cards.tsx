"use client";

import Link from "next/link";
import type { useRouter } from "next/navigation";
import { useState } from "react";
import { visibleTags } from "@/lib/tags";
import { Card } from "@/components/ui/card";
import { cx } from "@/components/ui/cx";
import { EntityImage } from "@/components/ui/entity-image";
import { Tag } from "@/components/ui/tag";
import { useToast } from "@/components/ui/toast";
import type { EntityConfig, LibraryCard } from "./entity-library-config";
import type { ViewMode } from "./entity-library-storage";

/** The card collection, in grid (rich cards) or list (compact rows) view. */
export function LibraryCards({
  cards,
  config,
  view,
  cardAction,
  router,
}: {
  cards: readonly LibraryCard[];
  config: EntityConfig;
  view: ViewMode;
  cardAction: EntityConfig["cardAction"];
  router: ReturnType<typeof useRouter>;
}) {
  const toast = useToast();
  const [cloningId, setCloningId] = useState<string | null>(null);
  const cloneFn = config.clone;
  const cloneCard = async (card: LibraryCard) => {
    if (!cloneFn || cloningId !== null) return;
    setCloningId(card.id);
    const result = await cloneFn(card.id);
    setCloningId(null);
    if (result.ok) {
      toast.push({ title: `${card.name || "Untitled"} duplicated`, description: "Opening the copy.", tone: "success" });
      router.push(`${config.basePath}/${result.data.id}`);
    } else {
      toast.push({ title: "Duplicate failed", description: result.error.message, tone: "error" });
    }
  };
  // A button (not a nested anchor — the card is already a Link);
  // `.hover-reveal` keeps it quiet on pointer devices, always visible on touch.
  const actionButtonClass =
    "hover-reveal shrink-0 cursor-pointer rounded-md border border-ink-600 bg-ink-850/90 px-2 py-1 text-xs text-paper-300 hover:border-accent-500/60 hover:text-accent-300";
  const cloneButton = (card: LibraryCard) =>
    cloneFn ? (
      <button
        type="button"
        aria-label={`Duplicate ${card.name || "this entry"}`}
        disabled={cloningId !== null}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void cloneCard(card);
        }}
        className={actionButtonClass}
      >
        {cloningId === card.id ? "Duplicating…" : "Duplicate"}
      </button>
    ) : null;
  if (view === "list") {
    return (
      <div className="flex flex-col gap-1.5">
        {cards.map((card) => (
          <Link key={card.id} href={`${config.basePath}/${card.id}`} className="group">
            <Card interactive className="flex items-center gap-3 px-3 py-1.5">
              <EntityImage
                imageId={card.imageId}
                name={card.name}
                className={cx("shrink-0 rounded text-[10px]", config.square ? "size-9" : "h-9 w-14")}
              />
              <span className="prose-display min-w-0 flex-none truncate text-sm group-hover:text-accent-300 sm:w-56">
                {card.name}
              </span>
              <span className="flex min-w-0 flex-wrap items-center gap-1">
                {config.cardChips?.(card).map((chip) => (
                  <Tag key={chip.label}>
                    {chip.swatch ? (
                      <span aria-hidden className="mr-1 inline-block size-2 rounded-full border border-ink-500 align-middle" style={{ backgroundColor: chip.swatch }} />
                    ) : null}
                    {chip.label}
                  </Tag>
                ))}
                {visibleTags(card.tags)
                  .slice(0, 3)
                  .map((t) => (
                    <Tag key={t}>{t}</Tag>
                  ))}
              </span>
              <span className="ml-auto hidden max-w-72 truncate text-xs text-paper-500 lg:inline">{card.description}</span>
              {cloneButton(card)}
            </Card>
          </Link>
        ))}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map((card) => (
        <Link key={card.id} href={`${config.basePath}/${card.id}`} className="group">
          <Card interactive className="flex h-full gap-3 p-4">
            <EntityImage
              imageId={card.imageId}
              name={card.name}
              className={cx("shrink-0 rounded-md text-lg", config.square ? "size-16" : "h-16 w-24")}
            />
            <div className="min-w-0">
              <h2 className="prose-display truncate text-base group-hover:text-accent-300">{card.name}</h2>
              {card.description ? (
                <p className="mt-0.5 line-clamp-2 text-xs text-paper-400">{card.description}</p>
              ) : null}
              <div className="mt-1.5 flex flex-wrap gap-1">
                {card.kind ? <Tag tone="accent">{card.kind}</Tag> : null}
                {config.cardChips?.(card).map((chip) => (
                  <Tag key={chip.label}>
                    {chip.swatch ? (
                      <span aria-hidden className="mr-1 inline-block size-2 rounded-full border border-ink-500 align-middle" style={{ backgroundColor: chip.swatch }} />
                    ) : null}
                    {chip.label}
                  </Tag>
                ))}
                {visibleTags(card.tags)
                  .slice(0, 3)
                  .map((t) => (
                    <Tag key={t}>{t}</Tag>
                  ))}
              </div>
            </div>
            {cardAction || cloneFn ? (
              <div className="ml-auto flex shrink-0 flex-col items-end gap-1 self-start">
                {cardAction ? (
                  <button
                    type="button"
                    aria-label={cardAction.ariaLabel(card)}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      router.push(cardAction.href(card));
                    }}
                    className={actionButtonClass}
                  >
                    {cardAction.label}
                  </button>
                ) : null}
                {cloneButton(card)}
              </div>
            ) : null}
          </Card>
        </Link>
      ))}
    </div>
  );
}
