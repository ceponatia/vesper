import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { clothingCategories, garmentBlueprintForSeed, type BraOverrides } from "@/contracts";
import { GarmentTemplatePreview } from "./garment-template-preview";

const renderPreview = (category: string, coverage: readonly string[], braOverrides: BraOverrides | null = null) =>
  renderToStaticMarkup(
    createElement(GarmentTemplatePreview, { category, coverage, braOverrides, onChange: () => undefined }),
  );

describe("garment parts & interactions in the item form", () => {
  it.each(clothingCategories)("shows the selected $label template rather than a copied list", (category) => {
    const graph = garmentBlueprintForSeed({ categoryId: category.id, coverage: category.coverage });
    const html = renderPreview(category.id, category.coverage);
    expect(html).toContain("Garment parts &amp; interactions");
    expect(html).not.toMatch(/<details[^>]*\bopen(?:=| |>)/u);
    for (const node of graph.nodes) {
      const label = node.id === graph.rootNodeId ? "Garment body" : (node.aliases[0] ?? node.id.replace(/_/g, " "));
      expect(html).toContain(`>${label}<`);
    }
    expect(html.includes("No special interactions.")).toBe(graph.behaviors.length === 0);
    expect(html.includes("Fastening style")).toBe(category.id === "bra");
  });

  it("changes the eligible parts immediately with the current form settings", () => {
    expect(renderPreview("bra", ["chest"])).toContain("(3 hooks)");
    const tie = renderPreview("bra", ["chest"], { fastening: "tie_back", shoulderStraps: "fixed" });
    expect(tie).toContain(">back tie<");
    expect(tie).toContain("Tie and untie");
    expect(tie).toContain("Use category defaults");
    expect(tie).not.toContain("Adjust strap");
    expect(tie).not.toContain("(3 hooks)");
    const pullover = renderPreview("bra", ["chest"], { fastening: "pullover", shoulderStraps: "fixed" });
    expect(pullover).toContain('value="pullover" selected=""');
    expect(pullover).toContain("No special interactions.");
    expect(pullover).not.toContain(">clasp<");
    expect(renderPreview("footwear", ["feet"], { fastening: "tie_back" })).not.toContain("Tie and untie");
    expect(renderPreview("", [])).toBe("");
  });
});
