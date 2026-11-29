import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageProfileTask, ResolvedImageProfile } from "@vesper/image-system";
import { FULLY_COVERED } from "@/contracts";
import { DiagnosticCollector, type DiagnosticSink } from "@/contracts/diagnostics";
import {
  attr,
  identityCandidateFixture as candidate,
  identityProvenanceFixture as record,
  laneProbeBareExposure,
  laneProbeShadowInput,
  makeProfile,
  resolvedImageProfileFixture,
} from "@/server/test-support";
import { expectDiagnostic } from "@/test/diagnostics";

/**
 * Lane wiring for the three identity-critical lanes (identity packs 5B,
 * unconditional since the slice-7 close-out removed the rollout flag): every
 * lane sources its identity reference through `identityPackRenderReferences`,
 * provenance lands on the row's meta, and an ineligible pack refuses the
 * render instead of substituting another image.
 */

vi.mock("../ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai")>();
  return {
    ...actual,
    isDemoMode: vi.fn(),
    hasReplicate: vi.fn(),
    hasImageProviderForModel: vi.fn(() => true),
    classifyImageFailure: vi.fn(),
  };
});
vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, db: vi.fn() };
});
vi.mock("../events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../events")>();
  return { ...actual, logEvent: vi.fn() };
});
vi.mock("./assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./assets")>();
  return { ...actual, runImagePipeline: vi.fn() };
});
vi.mock("./asset-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./asset-storage")>();
  return { ...actual, readImageBytes: vi.fn() };
});
vi.mock("./chat-reference-tracking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-reference-tracking")>();
  return { ...actual, reserveChatReference: vi.fn(), publishReadyChatReference: vi.fn() };
});
vi.mock("./model-profiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles")>();
  return { ...actual, resolveImageProfileForTask: vi.fn() };
});
vi.mock("./gameplay-image-system", () => ({ runGameplayImage: vi.fn() }));
vi.mock("./portrait-image-system", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./portrait-image-system")>();
  return { ...actual, runPortraitEdit: vi.fn() };
});
vi.mock("./identity-pack-consume", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./identity-pack-consume")>();
  return { ...actual, identityPackRenderReferences: vi.fn() };
});
vi.mock("./scene", () => ({ composeSceneSpec: vi.fn(), renderResolvedScene: vi.fn() }));
vi.mock("./chat-look", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-look")>();
  return { ...actual, latestChatLook: vi.fn() };
});
vi.mock("@/server/log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDiagnostics: vi.fn(),
}));

import { diag } from "@/contracts/diagnostics";
import { logDiagnostics } from "@/server/log";
import { hasReplicate, isDemoMode } from "../ai";
import { db } from "../db";
import { readImageBytes, type ImageRow } from "./asset-storage";
import { ImageProduceError, runImagePipeline, type ImagePipelineOptions } from "./assets";
import { publishReadyChatReference, reserveChatReference } from "./chat-reference-tracking";
import { identityPackRenderReferences, type IdentityPackRenderReferencesResult } from "./identity-pack-consume";
import { resolveImageProfileForTask } from "./model-profiles";
import { runGameplayImage } from "./gameplay-image-system";
import { runPortraitEdit } from "./portrait-image-system";
import { composeSceneSpec, renderResolvedScene, type RenderResolvedSceneInput } from "./scene";
import {
  CHAT_LOOK_VISUAL_CUT_MISSING,
  latestChatLook,
  renderChatLookImage,
  renderChatPlaceImage,
  type ChatLookVisualCut,
} from "./chat-look";
import { emptySceneRenderPlan } from "./prompts-scene-plan";
import { generateVariant, VARIANT_PROGRAM_UNBOUND } from "./variants";
import { renderCharacterSceneImage } from "./character-scene";
import { IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED } from "./character-prompt-program";

const mockConsume = vi.mocked(identityPackRenderReferences);
const mockIntent = vi.mocked(runGameplayImage);
const mockPortraitEdit = vi.mocked(runPortraitEdit);
const mockPipeline = vi.mocked(runImagePipeline);
const mockResolve = vi.mocked(resolveImageProfileForTask);
const mockLook = vi.mocked(latestChatLook);
const mockScene = vi.mocked(renderResolvedScene);

/** Sequential row reads: each entry answers one `db().select()...` await. */
const rowQueue: unknown[][] = [];
/** Every pipeline reservation, in call order — meta assertions read these. */
const pipelineCalls: ImagePipelineOptions[] = [];

/**
 * The bound Qwen 2511 profile for a task. Every character edit lane compiles
 * its prompt program on (slug, task, key) and fails the row when no row
 * exists, so an unbound slug would refuse before the identity seam these cases
 * are about is ever reached.
 */
const resolved = (task: ImageProfileTask): ResolvedImageProfile =>
  resolvedImageProfileFixture({
    slug: "qwen/qwen-image-edit-2511",
    task,
    key: task === "chat_look" ? "chat-look-standard" : `${task}-standard`,
    referencePolicy: { requiredRoles: ["identity"] },
  });

const packBuffer = Buffer.from("pack-bytes");

const packOk = (): Extract<IdentityPackRenderReferencesResult, { ok: true }> => ({
  ok: true,
  references: [
    {
      reference: { role: "identity", required: true, priority: 1, sourceImageId: "imgportrait", buffer: packBuffer },
      provenance: record("canonical_identity", "imgportrait"),
      candidate: { ...candidate("canonical_identity", true, "imgportrait"), sourceImageId: "imgportrait" },
      source: "uploaded",
      appearanceRevision: null,
    },
  ],
  provenance: [record("canonical_identity", "imgportrait")],
});

const packRefused = (): IdentityPackRenderReferencesResult => ({
  ok: false,
  code: "profile_ineligible",
  error: "identity references unavailable (images.identity_pack.profile_ineligible.no_roles)",
});

beforeEach(() => {
  vi.resetAllMocks();
  rowQueue.length = 0;
  pipelineCalls.length = 0;
  vi.mocked(isDemoMode).mockReturnValue(false);
  vi.mocked(hasReplicate).mockReturnValue(true);
  vi.mocked(db).mockImplementation(() => {
    const chain = {
      select: () => chain,
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(rowQueue.shift() ?? []),
    };
    return chain as unknown as ReturnType<typeof db>;
  });
  vi.mocked(reserveChatReference).mockImplementation(async (_asset, _key, _isCurrent, mayReserve = true) =>
    mayReserve ? { kind: "reserved", asset: { id: "imgnew" } as ImageRow } : { kind: "stale" });
  vi.mocked(publishReadyChatReference).mockResolvedValue(true);
  // The reserve → produce → settle shell, minus the database: precondition
  // failures reserve-and-fail, produce failures fail, successes read ready.
  mockPipeline.mockImplementation(async (opts) => {
    pipelineCalls.push(opts);
    if ((opts.failedPrecondition ?? null) !== null) return { imageId: "imgnew", status: "failed" };
    const asset = { id: "imgnew" } as ImageRow;
    const produced = await opts.produce(asset);
    if (produced.ok) await opts.onReady?.(asset);
    return { imageId: "imgnew", status: produced.ok ? "ready" : "failed" };
  });
  mockIntent.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
  mockPortraitEdit.mockResolvedValue({ ok: true, image: Buffer.from("rendered") });
  mockScene.mockResolvedValue("imgscene");
  vi.mocked(composeSceneSpec).mockResolvedValue(emptySceneRenderPlan());
});

// `updatedAt` is load-bearing: the lane folds the character row's revision into
// the standalone read token that names the visual cut its prompt was compiled
// from. The adult apparent-age band is too — the program's age anchor is
// mandatory and fails closed without one, and these cases are about the
// identity seam, not the anchor.
const characterRow = {
  id: "charaaaaaaaaaaaaaaaaaaaa",
  name: "Mira",
  profile: makeProfile({ attributes: [attr("identity.apparent_age", "late_twenties", "base")] }),
  avatarImageId: "imgavatar",
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

describe("variant lane", () => {
  const run = (sink?: DiagnosticSink) =>
    generateVariant({
      characterId: "charaaaaaaaaaaaaaaaaaaaa",
      userId: "user1",
      kind: "pose",
      instruction: "arms crossed",
      ...(sink === undefined ? {} : { sink }),
    });

  it("sends the pack's candidates and records their provenance on the row", async () => {
    mockResolve.mockResolvedValue(resolved("variant"));
    rowQueue.push([characterRow]); // the character read is the lane's only direct row read
    mockConsume.mockResolvedValue(packOk());

    await run();
    expect(mockConsume).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: "user1", characterId: "charaaaaaaaaaaaaaaaaaaaa" }),
    );
    const intent = mockPortraitEdit.mock.calls[0]?.[0];
    expect(intent?.references.map((ref) => ref.buffer)).toEqual([packBuffer]);
    expect(intent?.references[0]?.sourceImageId).toBe("imgportrait");
    const asset = pipelineCalls[0]?.asset;
    expect(asset?.sourceImageId).toBe("imgportrait");
    expect(asset?.meta?.identityReferences).toEqual([record("canonical_identity", "imgportrait")]);
  });

  it("an ineligible pack refuses the render — failed row, no provider call, no substitute read", async () => {
    mockResolve.mockResolvedValue(resolved("variant"));
    rowQueue.push([characterRow]);
    mockConsume.mockResolvedValue(packRefused());

    await run();
    expect(mockPortraitEdit).not.toHaveBeenCalled();
    expect(vi.mocked(readImageBytes)).not.toHaveBeenCalled();
    expect(pipelineCalls).toHaveLength(1); // the refusal is on record as this lane's failed row
    expect(pipelineCalls[0]?.asset.meta && "identityReferences" in pipelineCalls[0].asset.meta).toBe(false);
  });

  /**
   * The compiled program is this lane's only prompt (#251): a model with no
   * active binding fails the row before provider spend, naming the row to add,
   * and stores no prompt — never a prose stand-in.
   */
  it("an unbound model fails the row before provider spend, naming the row to add", async () => {
    mockResolve.mockResolvedValue(
      resolvedImageProfileFixture({ slug: "test-only/unbound-variant", task: "variant", key: "variant-standard" }),
    );
    rowQueue.push([characterRow]);
    mockConsume.mockResolvedValue(packOk());
    const sink = new DiagnosticCollector();

    await run(sink);
    expect(mockPortraitEdit).not.toHaveBeenCalled();
    expect(pipelineCalls[0]?.failedPrecondition).toContain("test-only/unbound-variant");
    expect(pipelineCalls[0]?.asset.prompt).toBe("");
    expectDiagnostic(sink, VARIANT_PROGRAM_UNBOUND);
  });
});

describe("chat_look lane", () => {
  /** The subject's committed cut, as the look job hands it over. */
  const lookCut = (): ChatLookVisualCut => ({ ...laneProbeShadowInput(), subjectId: characterRow.id });
  /** `null` mints with no committed cut — the corrupt-membership path. */
  const run = (visual: ChatLookVisualCut | null = lookCut()) =>
    renderChatLookImage({
      chatId: "chat1",
      userId: "user1",
      characterId: characterRow.id,
      lookKey: "key1",
      acceptedPortraitId: "imgportrait",
      lookRequestKey: "look-request",
      lookAuthority: { version: 1, fingerprint: "look-authority" },
      outfit: "a linen sundress",
      outfitExposed: false,
      exposure: FULLY_COVERED,
      ...(visual === null ? {} : { visual }),
    });

  it("the pack's references feed the edit, provenance rides the meta — no direct row reads", async () => {
    mockResolve.mockResolvedValue(resolved("chat_look"));
    mockConsume.mockResolvedValue(packOk());

    expect(await run()).toBe("imgnew");
    expect(vi.mocked(db)).not.toHaveBeenCalled(); // no direct avatar row read
    const intent = mockIntent.mock.calls[0]?.[1];
    expect(intent?.references.map((ref) => ref.buffer)).toEqual([packBuffer]);
    const meta = pipelineCalls[0]?.asset.meta;
    expect(meta?.lookKey).toBe("key1");
    expect(meta?.identityReferences).toEqual([record("canonical_identity", "imgportrait")]);
  });

  it("an ineligible pack refuses the mint before any row is reserved", async () => {
    mockResolve.mockResolvedValue(resolved("chat_look"));
    mockConsume.mockResolvedValue(packRefused());

    expect(await run()).toBeNull();
    expect(mockPipeline).not.toHaveBeenCalled();
    expect(mockIntent).not.toHaveBeenCalled();
  });

  /**
   * A mint with no committed cut has nothing to compile and no second prompt
   * system to fall back on (#251): it refuses before the pack's owned byte
   * reads and before any row is reserved, and the drained diagnostic says why.
   */
  it("a mint with no committed cut refuses before the pack is read or a row is reserved", async () => {
    mockResolve.mockResolvedValue(resolved("chat_look"));
    mockConsume.mockResolvedValue(packOk());

    expect(await run(null)).toBeNull();
    expect(mockConsume).not.toHaveBeenCalled();
    expect(mockPipeline).not.toHaveBeenCalled();
    expect(vi.mocked(logDiagnostics)).toHaveBeenCalledWith(
      "images.chat_look",
      expect.arrayContaining([expect.objectContaining({ code: CHAT_LOOK_VISUAL_CUT_MISSING })]),
      expect.objectContaining({ chatId: "chat1" }),
    );
  });

  it("a refusal's diagnostics drain into the process log — the detached job has no other record", async () => {
    mockResolve.mockResolvedValue(resolved("chat_look"));
    mockConsume.mockImplementation(async (input) => {
      input.sink?.push(diag("warn", "images.identity_pack.profile_ineligible", "no eligible roles"));
      return packRefused();
    });

    expect(await run()).toBeNull();
    expect(vi.mocked(logDiagnostics)).toHaveBeenCalledWith(
      "images.chat_look",
      expect.arrayContaining([expect.objectContaining({ code: "images.identity_pack.profile_ineligible" })]),
      expect.objectContaining({ chatId: "chat1", characterId: "charaaaaaaaaaaaaaaaaaaaa" }),
    );
  });

  /**
   * PROTECTS (#686): a failed chat-look render keeps this lane's ruled THROW
   * shape (the shell's warn diagnostic and the error-carrying event line) and
   * still hands the pipeline its attempt record, so the failed row records
   * `meta.render` exactly as a failed variant row does. The bad
   * implementation this kills throws a plain `Error`: the row then keeps no
   * attempt record, and the ids a Civitai transport records before its
   * download outlive a failure that already proved the output unrecoverable
   * — a false recovery offer. That the pipeline merges a thrown
   * `ImageProduceError`'s meta into the row at all is `assets.int.test.ts`'s
   * claim; this one is that the chat-look lane actually throws it, with the
   * real attempt attached.
   */
  it("a failed render throws its attempt record with it", async () => {
    mockResolve.mockResolvedValue(resolved("chat_look"));
    mockConsume.mockResolvedValue(packOk());
    const attempt = { modelSlug: "qwen/qwen-image-edit-2511", predictionId: "wf-1", shape: null };
    mockIntent.mockResolvedValue(
      {
        ok: false,
        error: "Civitai output download failed (civitai_output_too_large; retry=never)",
        attempt,
      } as unknown as Awaited<ReturnType<typeof runGameplayImage>>,
    );
    let thrown: unknown;
    mockPipeline.mockImplementation(async (opts) => {
      try {
        await opts.produce({ id: "imgnew" } as unknown as ImageRow);
      } catch (caught) {
        thrown = caught;
      }
      return { imageId: "imgnew", status: "failed" };
    });

    expect(await run()).toBeNull();

    expect(thrown).toBeInstanceOf(ImageProduceError);
    if (!(thrown instanceof ImageProduceError)) throw new Error("expected an ImageProduceError");
    expect(thrown.message).toBe("Civitai output download failed (civitai_output_too_large; retry=never)");
    expect(thrown.meta).toEqual({ render: attempt });
  });
});

describe("chat_place lane", () => {
  const run = (sketch = "Warm terracotta tiles; copper pans.") =>
    renderChatPlaceImage({ chatId: "chat1", ownerId: "user1", placeName: "the kitchen", sketch, sketchGeneration: "sketch-v1" });

  /**
   * PROTECTS (#686): a failed place-shot render keeps this lane's ruled THROW
   * shape and still hands the pipeline its attempt record, exactly as the
   * chat-look anchor's above — this lane has no identity pack to refuse
   * through, so the throw path was otherwise untested.
   */
  it("a failed render throws its attempt record with it", async () => {
    mockResolve.mockResolvedValue(resolved("chat_place"));
    const attempt = { modelSlug: "qwen/qwen-image-2512", predictionId: "wf-2", shape: null };
    mockIntent.mockResolvedValue(
      {
        ok: false,
        error: "Civitai output download failed (civitai_output_undelivered; retry=reconcile)",
        attempt,
      } as unknown as Awaited<ReturnType<typeof runGameplayImage>>,
    );
    let thrown: unknown;
    mockPipeline.mockImplementation(async (opts) => {
      try {
        await opts.produce({ id: "imgnew" } as unknown as ImageRow);
      } catch (caught) {
        thrown = caught;
      }
      return { imageId: "imgnew", status: "failed" };
    });

    expect(await run()).toBeNull();

    expect(thrown).toBeInstanceOf(ImageProduceError);
    if (!(thrown instanceof ImageProduceError)) throw new Error("expected an ImageProduceError");
    expect(thrown.message).toBe("Civitai output download failed (civitai_output_undelivered; retry=reconcile)");
    expect(thrown.meta).toEqual({ render: attempt });
  });
});

describe("scene (chat cast) lane", () => {
  const member = (overrides: Partial<Parameters<typeof renderCharacterSceneImage>[0]["cast"][number]> = {}) => ({
    characterId: "charaaaaaaaaaaaaaaaaaaaa",
    name: "Mira",
    profile: makeProfile(),
    identityImageId: "imgavatar" as string | null,
    ...overrides,
  });

  const run = (cast: Parameters<typeof renderCharacterSceneImage>[0]["cast"]) =>
    renderCharacterSceneImage({ characterId: "charaaaaaaaaaaaaaaaaaaaa", userId: "user1", cast, chatId: "chat1" });

  const sceneInput = (): RenderResolvedSceneInput | undefined => mockScene.mock.calls[0]?.[0];

  it("a minted chat look STAYS the identity reference — the pack is not asked (5B ruling)", async () => {
    mockResolve.mockResolvedValue(resolved("scene"));
    const lookBytes = Buffer.from("look");
    mockLook.mockResolvedValue({ imageId: "imglook", buffer: lookBytes, appearanceRevision: null });

    await run([member({ lookKey: "fresh" })]);
    expect(mockConsume).not.toHaveBeenCalled();
    const input = sceneInput();
    expect(input?.referenceBuffers.get("imglook")).toBe(lookBytes);
    expect(input?.identityProvenance).toBeUndefined();
    expect(input?.failedPrecondition).toBeNull();
  });

  it("the look-less member's anchor comes from the pack, with provenance for what was sent", async () => {
    mockResolve.mockResolvedValue(resolved("scene"));
    mockConsume.mockResolvedValue(packOk());

    await run([member()]);
    expect(mockConsume).toHaveBeenCalledTimes(1);
    const input = sceneInput();
    expect(input?.referenceBuffers.get("imgportrait")).toBe(packBuffer);
    expect(input?.identityProvenance).toEqual([record("canonical_identity", "imgportrait")]);
    const castRef = input?.references.find((ref) => ref.kind === "character");
    expect(castRef?.imageId).toBe("imgportrait");
    expect(castRef?.source).toBe("uploaded");
    expect(input?.failedPrecondition).toBeNull();
  });

  it("a member with no ACCEPTED portrait renders from text — nothing to refuse", async () => {
    mockResolve.mockResolvedValue(resolved("scene"));

    // The cast carries the accepted pointer, so this is equally the character
    // whose newest portrait nobody has accepted: neither substitutes an image.
    await run([member({ identityImageId: null })]);
    expect(mockConsume).not.toHaveBeenCalled();
    const input = sceneInput();
    expect(input?.referenceBuffers.size).toBe(0);
    expect(input?.failedPrecondition).toBeNull();
  });

  it("an ineligible pack refuses the scene rather than dropping the reference", async () => {
    mockResolve.mockResolvedValue(resolved("scene"));
    mockConsume.mockResolvedValue(packRefused());

    await run([member()]);
    const input = sceneInput();
    expect(input?.failedPrecondition).toContain("Mira");
    expect(input?.failedPrecondition).toContain("identity references unavailable");
    expect(input?.identityProvenance).toBeUndefined();
  });

  /**
   * NO NON-ADULT IS DRAWN UNDRESSED (owner ruling 2026-10-01). A cast member
   * whose apparent age is not a resolved adult and whose committed coverage
   * reads bare fails the WHOLE scene before any provider, with the prompt
   * seam's own words — no cast is compiled, so no "is bare" sentence exists to
   * send. The chat turn goes on; only the picture is refused.
   */
  describe("a cast member's committed cut that would draw a non-adult undressed", () => {
    const runWithCut = async (band: string, bare: boolean) => {
      mockResolve.mockResolvedValue(resolved("scene"));
      mockConsume.mockResolvedValue(packOk());
      const profile = makeProfile({ attributes: [attr("identity.apparent_age", band, "base")] });
      const subject = member({ profile, ...(bare ? { outfit: "", exposure: laneProbeBareExposure() } : {}) });
      // The exposure check reads the REALIZED cast (`appliedVisuals` from
      // `applySceneCastVisual`), never `member.exposure` on its own —
      // `applySceneCastVisual` only realizes a cut for a subject the resolved
      // PLAN names (`specKeys`, scene-subject-visual.ts). The suite's own
      // `beforeEach` default, `emptySceneRenderPlan()`, names nobody
      // (`focal: null, others: []`), so without this override nothing would
      // ever be realized and the seam would see an empty cast on every case —
      // the same reason `character-scene-lora.test.ts`'s own `plan()` fixture
      // names "Mira" as focal.
      vi.mocked(composeSceneSpec).mockResolvedValue({
        ...emptySceneRenderPlan(),
        focal: { name: subject.name, action: "sitting", outfitSummary: "" },
      });
      const sink = new DiagnosticCollector();
      await renderCharacterSceneImage({
        characterId: subject.characterId,
        userId: "user1",
        cast: [subject],
        chatId: "chat1",
        subjectVisuals: new Map([[subject.characterId, { ...laneProbeShadowInput(profile), subjectId: subject.characterId }]]),
        sink,
      });
      return sink;
    };

    it("refuses a minor whose coverage reads bare, naming the cause", async () => {
      const sink = await runWithCut("teen", true);
      const input = sceneInput();
      expect(input?.failedPrecondition).toContain("does not resolve to an adult");
      expect(input && "cast" in input).toBe(false);
      expectDiagnostic(sink, IMAGE_CHARACTER_PROMPT_NON_ADULT_EXPOSED);
    });

    it("renders a minor whose coverage is dressed, and an adult who is bare — the controls", async () => {
      await runWithCut("teen", false);
      expect(sceneInput()?.failedPrecondition).toBeNull();

      mockScene.mockClear();
      await runWithCut("late_twenties", true);
      expect(sceneInput()?.failedPrecondition).toBeNull();
      expect(sceneInput()?.cast).toHaveLength(1);
    });
  });

  it("a LATER member's refusal sends no provenance for the earlier member either — a refused row must not claim sends", async () => {
    mockResolve.mockResolvedValue(resolved("scene"));
    mockConsume.mockResolvedValueOnce(packOk()).mockResolvedValueOnce(packRefused());

    await run([member(), member({ characterId: "charbbbbbbbbbbbbbbbbbbbb", name: "Nadia" })]);
    expect(mockConsume).toHaveBeenCalledTimes(2);
    const input = sceneInput();
    expect(input?.failedPrecondition).toContain("Nadia");
    expect(input?.identityProvenance).toBeUndefined();
  });
});
