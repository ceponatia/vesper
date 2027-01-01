import { describe, expect, it } from "vitest";
import { parseSegments } from "./segmenter";

const KNOWN = ["Maya", "Rhett Calloway"];

describe("parseSegments", () => {
  it("returns a single narrator segment when there are no tags", () => {
    const text = "The rain kept falling.\n\nNobody spoke for a while.";
    expect(parseSegments(text, KNOWN)).toEqual([{ speaker: null, content: text }]);
  });

  it("splits narrator prose and tagged dialogue", () => {
    const text = 'The door creaked open.\n[Maya] "You came back."\n\nShe stepped aside.';
    expect(parseSegments(text, KNOWN)).toEqual([
      { speaker: null, content: "The door creaked open." },
      { speaker: "Maya", content: '"You came back."' },
      { speaker: null, content: "She stepped aside." },
    ]);
  });

  it("treats unknown bracketed names as narrator prose", () => {
    const text = '[Stranger] "Who goes there?"';
    expect(parseSegments(text, KNOWN)).toEqual([{ speaker: null, content: text }]);
  });

  it("matches tag names case-insensitively and returns canonical casing", () => {
    const segments = parseSegments('[maya] "Hi."', KNOWN);
    expect(segments).toEqual([{ speaker: "Maya", content: '"Hi."' }]);
  });

  it("continues a speaker segment across soft-wrapped untagged lines", () => {
    const text = '[Maya] "It was a long week,\nand I kept thinking about the lake."';
    expect(parseSegments(text, KNOWN)).toEqual([
      { speaker: "Maya", content: '"It was a long week,\nand I kept thinking about the lake."' },
    ]);
  });

  it("ends a speaker segment at a blank line", () => {
    const text = '[Maya] "Stay."\n\nThe lamp guttered.';
    expect(parseSegments(text, KNOWN)).toEqual([
      { speaker: "Maya", content: '"Stay."' },
      { speaker: null, content: "The lamp guttered." },
    ]);
  });

  it("merges consecutive same-speaker tags with a paragraph break", () => {
    const text = '[Maya] "First."\n\n[Maya] "Second."';
    expect(parseSegments(text, KNOWN)).toEqual([{ speaker: "Maya", content: '"First."\n\n"Second."' }]);
  });

  it("handles multiple speakers including multi-word names", () => {
    const text = '[Maya] "Ready?"\n[Rhett Calloway] "Born ready."\nThe horses stamped.\n\nDust rose.';
    expect(parseSegments(text, KNOWN)).toEqual([
      { speaker: "Maya", content: '"Ready?"' },
      { speaker: "Rhett Calloway", content: '"Born ready."\nThe horses stamped.' },
      { speaker: null, content: "Dust rose." },
    ]);
  });

  it("keeps narrator paragraphs in one segment across blank lines", () => {
    const text = "Paragraph one.\n\nParagraph two.";
    expect(parseSegments(text, KNOWN)).toEqual([{ speaker: null, content: "Paragraph one.\n\nParagraph two." }]);
  });
});

describe("parseSegments — standalone-quote attribution (attributeStandaloneQuotes)", () => {
  const OPT = { attributeStandaloneQuotes: true };

  it("attributes a whole-line quote to the sole known name, as if tagged", () => {
    const text = 'Mara leans against the doorframe.\n"You came back."';
    expect(parseSegments(text, ["Mara"], OPT)).toEqual([
      { speaker: null, content: "Mara leans against the doorframe." },
      { speaker: "Mara", content: '"You came back."' },
    ]);
  });

  it("allows the narrator's typographic quotes too", () => {
    expect(parseSegments("“You came back.”", ["Mara"], OPT)).toEqual([
      { speaker: "Mara", content: "“You came back.”" },
    ]);
  });

  it("attributes a multi-line quoted paragraph as one speaker segment", () => {
    const text = '"It was a long week,\nand I kept thinking about the lake."';
    expect(parseSegments(text, ["Mara"], OPT)).toEqual([
      { speaker: "Mara", content: '"It was a long week,\nand I kept thinking about the lake."' },
    ]);
  });

  it("leaves a quote with a trailing beat as narrator prose", () => {
    const text = '"You came back," she says, not looking up.';
    expect(parseSegments(text, ["Mara"], OPT)).toEqual([{ speaker: null, content: text }]);
  });

  it("leaves a quote embedded in a narration sentence as narrator prose", () => {
    const text = 'her mother\'s voice drifts from the back: "Sabrina!"';
    expect(parseSegments(text, ["Sabrina"], OPT)).toEqual([{ speaker: null, content: text }]);
  });

  it("is a no-op with the option off (default behavior unchanged)", () => {
    const text = 'Mara leans against the doorframe.\n"You came back."';
    // Both the untagged narration and the bare quote fold into one narrator segment.
    expect(parseSegments(text, ["Mara"])).toEqual([{ speaker: null, content: text }]);
  });

  it("ignores the option when more than one name is known (ambiguous speaker)", () => {
    const text = '"You came back."';
    expect(parseSegments(text, KNOWN, OPT)).toEqual([{ speaker: null, content: text }]);
  });

  it("a reply that uses tags is tag-disciplined: untagged quotes are NOT the character", () => {
    // Owner report 2026-07-11: the model tags every character line and writes a side
    // NPC's dialogue as her own quoted paragraph — that quote must stay prose, not
    // wear the character's chip (and not merge with the character's next tagged line).
    const text = '[Maya] "Tagged line."\n\n"Untagged quote — someone else\'s."';
    expect(parseSegments(text, ["Maya"], OPT)).toEqual([
      { speaker: "Maya", content: '"Tagged line."' },
      { speaker: null, content: '"Untagged quote — someone else\'s."' },
    ]);
  });

  it("side-NPC quotes between tagged character lines stay prose (the Amanda shape)", () => {
    const text = [
      "Melissa doubles over laughing.",
      "",
      '[Melissa] "The look on your face —"',
      "",
      "Amanda's mouth opens. Closes. Opens again.",
      "",
      '"That is not something to joke about!"',
      "",
      '[Melissa] "Both of those things," she corrects.',
    ].join("\n");
    expect(parseSegments(text, ["Melissa"], OPT)).toEqual([
      { speaker: null, content: "Melissa doubles over laughing." },
      { speaker: "Melissa", content: '"The look on your face —"' },
      { speaker: null, content: "Amanda's mouth opens. Closes. Opens again.\n\n\"That is not something to joke about!\"" },
      { speaker: "Melissa", content: '"Both of those things," she corrects.' },
    ]);
  });

  it("a tag for a different (unknown) name does not disable quote attribution", () => {
    // Unknown bracketed names fail closed to prose and say nothing about the
    // character's own tag discipline.
    const text = '[Stranger] "Who goes there?"\n\n"Just me."';
    expect(parseSegments(text, ["Maya"], OPT)).toEqual([
      { speaker: null, content: '[Stranger] "Who goes there?"' },
      { speaker: "Maya", content: '"Just me."' },
    ]);
  });
});

describe("parseSegments — first-name tag aliasing (buildKnownMap)", () => {
  it("attributes a first-name tag to a full-name character (canonical casing returned)", () => {
    // The narrator shortens "Sabrina Carpenter" to [Sabrina]; it resolves, brackets never leak.
    expect(parseSegments('[Sabrina] "Hi."', ["Sabrina Carpenter"])).toEqual([
      { speaker: "Sabrina Carpenter", content: '"Hi."' },
    ]);
  });

  it("still matches the full name; a single-token name needs no alias", () => {
    expect(parseSegments('[Sabrina Carpenter] "Hi."', ["Sabrina Carpenter"])).toEqual([
      { speaker: "Sabrina Carpenter", content: '"Hi."' },
    ]);
    expect(parseSegments('[Mara] "Hi."', ["Mara"])).toEqual([{ speaker: "Mara", content: '"Hi."' }]);
  });

  it("fails closed when two known names share a first token (ambiguous → narrator prose)", () => {
    const known = ["Sabrina Carpenter", "Sabrina Lopez"];
    expect(parseSegments('[Sabrina] "Hi."', known)).toEqual([{ speaker: null, content: '[Sabrina] "Hi."' }]);
    // …but each unambiguous full name still resolves.
    expect(parseSegments('[Sabrina Lopez] "Hi."', known)).toEqual([{ speaker: "Sabrina Lopez", content: '"Hi."' }]);
  });

  it("an exact single-token name owns its key over another name's first-name alias", () => {
    expect(parseSegments('[Sabrina] "Hi."', ["Sabrina", "Sabrina Carpenter"])).toEqual([
      { speaker: "Sabrina", content: '"Hi."' },
    ]);
  });

  it("a recognized first-name tag makes the reply tag-disciplined (a later bare quote is someone else)", () => {
    const text = '[Sabrina] "Hi."\n\n"Someone else."';
    expect(parseSegments(text, ["Sabrina Carpenter"], { attributeStandaloneQuotes: true })).toEqual([
      { speaker: "Sabrina Carpenter", content: '"Hi."' },
      { speaker: null, content: '"Someone else."' },
    ]);
  });
});
