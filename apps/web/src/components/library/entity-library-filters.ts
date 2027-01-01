import type { EntityConfig, LibraryCard } from "./entity-library-config";
import type { CardGroup, FacetDef } from "./item-facets";

/** The loaded, server-scoped results are narrowed by the active bucket and client facets. */
export function deriveLibraryFacets(
  cardsAll: LibraryCard[],
  config: Pick<EntityConfig, "buckets" | "facets">,
  bucket: string,
  facetSel: Readonly<Record<string, string>>,
) {
  const bucketCards =
    config.buckets && bucket !== "all" ? cardsAll.filter((c) => config.buckets?.field(c) === bucket) : cardsAll;

  // Facets active under this bucket, in config order.
  const activeFacetDefs = (config.facets ?? []).filter((f) => !f.forBucket || f.forBucket === bucket);
  const facetMatch = (card: LibraryCard, def: FacetDef<LibraryCard>, optionId: string) =>
    def.matches
      ? def.matches(def.value?.(card), optionId)
      : def.values
        ? def.values(card).includes(optionId)
        : def.value?.(card) === optionId;
  const cards = bucketCards.filter((card) =>
    activeFacetDefs.every((def) => {
      const sel = facetSel[def.id];
      return !sel || facetMatch(card, def, sel);
    }),
  );
  const facetActive = Object.keys(facetSel).some((id) => activeFacetDefs.some((d) => d.id === id && facetSel[id]));

  // Option counts within the set filtered by every OTHER facet (standard
  // faceted search); options absent from the data are hidden unless selected.
  const facetOptionCounts = (def: FacetDef<LibraryCard>) => {
    const others = activeFacetDefs.flatMap((d) => {
      const sel = facetSel[d.id];
      return d.id !== def.id && sel ? [{ def: d, sel }] : [];
    });
    const base = bucketCards.filter((card) => others.every((other) => facetMatch(card, other.def, other.sel)));
    return def.options.flatMap((option) => {
      const count = base.filter((card) => facetMatch(card, def, option.id)).length;
      const selected = facetSel[def.id] === option.id;
      return count > 0 || selected ? [{ option, count, selected }] : [];
    });
  };

  return { bucketCards, cards, activeFacetDefs, facetActive, facetOptionCounts };
}

/** Stable-ordered sections for the grouped browse. */
export function groupCards(
  cards: readonly LibraryCard[],
  groupOf: (card: LibraryCard) => CardGroup | null,
): { group: CardGroup; cards: LibraryCard[] }[] | null {
  const sections = new Map<string, { group: CardGroup; cards: LibraryCard[] }>();
  for (const card of cards) {
    const group = groupOf(card);
    if (!group) return null; // this bucket doesn't group — render flat
    const section = sections.get(group.id) ?? { group, cards: [] };
    section.cards.push(card);
    sections.set(group.id, section);
  }
  const list = [...sections.values()].sort((a, b) => a.group.order - b.group.order);
  // A single section is noise, not organization.
  return list.length > 1 ? list : null;
}
