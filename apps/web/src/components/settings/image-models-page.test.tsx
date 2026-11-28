// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { imageModelProfileSchema } from "@vesper/image-system";
import { CIVITAI_QWEN_IMAGE_21_SLUG } from "@vesper/image-system/catalog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imageCatalogModelSchema } from "@/contracts/images/image-model-catalog";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
  me: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/lib/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/api")>();
  return {
    ...actual,
    meApi: { ...actual.meApi, get: mocks.me },
    adminImageModelsApi: { ...actual.adminImageModelsApi, list: mocks.list, update: mocks.update },
  };
});
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ push: mocks.toast }) }));
vi.mock("./image-lora-library", () => ({ ImageLoraLibrary: vi.fn(() => null) }));

import { ImageModelsPage } from "./image-models-page";

const rows = [
  { id: "disabled", description: "Echo", slug: "test/disabled", enabled: false },
  { id: "wiro", description: "Alpha", slug: "wiro/qwen/qwen-image-2-1", enabled: true },
  { id: "civitai", description: "Zulu", slug: CIVITAI_QWEN_IMAGE_21_SLUG, enabled: true },
  { id: "other-task", description: "Golf", slug: "test/golf", enabled: true },
].map((row) => imageCatalogModelSchema.parse({
  ...row,
  label: row.description,
  canGenerate: true,
  canEdit: false,
}));

const profiles = rows.filter((row) => row.id !== "other-task").map((row) =>
  imageModelProfileSchema.parse({
    id: `portrait-${row.id}`,
    imageModelId: row.id,
    key: "portrait-default",
    label: "Portrait default",
    task: "portrait",
    operation: "generate",
    promptStrategy: "text_to_image_description",
  }),
);

function modelsPanel() {
  return within(screen.getByRole("tabpanel", { name: "Models" }));
}

function orderedNames() {
  return modelsPanel().queryAllByRole("button").filter((button) =>
    button.getAttribute("aria-haspopup") === "dialog" && !button.hasAttribute("aria-label"),
  ).map((button) => button.querySelector("span")?.textContent);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  mocks.me.mockResolvedValue({ ok: true, data: { role: "admin" } });
  mocks.list.mockResolvedValue({ ok: true, data: { models: rows, profiles } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Image Models settings", () => {
  it("keeps Sort by between Task and the shared provider-aware Add flow", async () => {
    render(<ImageModelsPage />);
    const search = await screen.findByRole("textbox", { name: "Search models" });
    const task = screen.getByRole("combobox", { name: "Task" });
    const sort = screen.getByRole("combobox", { name: "Sort by" });
    const add = screen.getByRole("button", { name: "Add image model" });
    for (const [first, next] of [[search, task], [task, sort], [sort, add]] as const) {
      expect(first.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(add.textContent?.trim()).toBe("Add");
    fireEvent.click(add);
    const form = within(screen.getByRole("dialog"));
    expect(form.getByRole("heading", { name: "Add an image model" })).toBeTruthy();
    const provider = form.getByRole("combobox", { name: "Provider" });
    expect(form.queryByRole("option", { name: "OpenRouter" })).toBeNull();
    fireEvent.change(provider, { target: { value: "replicate" } });
    expect(form.getByRole("textbox", { name: "Replicate model path" })).toBeTruthy();
    fireEvent.change(provider, { target: { value: "civitai" } });
    expect(form.getByRole("combobox", { name: "Civitai hosted model" })).toBeTruthy();
    fireEvent.change(provider, { target: { value: "wiro" } });
    expect(form.getByRole("textbox", { name: "Wiro endpoint" })).toBeTruthy();
  });

  it("keeps Provider and filters while moving a successfully disabled row before the refetch returns", async () => {
    render(<ImageModelsPage />);
    const sort = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Sort by" });
    const task = screen.getByRole<HTMLSelectElement>("combobox", { name: "Task" });
    const search = screen.getByRole<HTMLInputElement>("textbox", { name: "Search models" });
    await waitFor(() => expect(orderedNames()).toEqual(["Alpha", "Golf", "Zulu", "Echo"]));
    expect(sort.value).toBe("alphabetical");
    fireEvent.change(task, { target: { value: "portrait" } });
    fireEvent.change(search, { target: { value: "a" } });
    expect(orderedNames()).toEqual(["Alpha", "Zulu", "Echo"]);
    fireEvent.change(sort, { target: { value: "provider" } });
    expect(orderedNames()).toEqual(["Zulu", "Alpha", "Echo"]);

    fireEvent.click(modelsPanel().getByRole("button", { name: /Zulu/ }));
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", { name: "Enabled in Image Models" });
    mocks.update.mockResolvedValueOnce({ ok: false, error: { message: "Test failure" } });
    fireEvent.click(checkbox);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Update failed" })));
    expect(checkbox.checked).toBe(true);
    expect(orderedNames()).toEqual(["Zulu", "Alpha", "Echo"]);
    expect(mocks.list).toHaveBeenCalledTimes(1);

    mocks.list.mockImplementationOnce(() => new Promise(() => {}));
    mocks.update.mockResolvedValueOnce({ ok: true, data: {} });
    fireEvent.click(checkbox);
    await waitFor(() => expect(orderedNames()).toEqual(["Alpha", "Zulu", "Echo"]));
    expect(mocks.update).toHaveBeenLastCalledWith("civitai", { enabled: false });
    expect(checkbox.checked).toBe(false);
    expect(sort.value).toBe("provider");
    expect(task.value).toBe("portrait");
    expect(search.value).toBe("a");
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });
});

it("places Defaults after LoRA Library and shows the shared and per-slot settings", async () => {
  const model = "wiro-exact-profile";
  const defaults = [
    { key: "reference", selection: model, effectiveLabel: "Seedream 5.5 (Wiro)" },
    { key: "reference:front_full:bare", selection: null, effectiveLabel: "Seedream 5.5 (Wiro)" },
  ].map((row) => ({ ...row, problem: null, options: [{ id: model, label: "Seedream 5.5 (Wiro)" }] }));
  const fetchDefaults = vi.fn(async () => Response.json({ defaults }));
  vi.stubGlobal("fetch", fetchDefaults);
  render(<ImageModelsPage />);
  const tab = await screen.findByRole("tab", { name: "Defaults" });
  const lora = screen.getByRole("tab", { name: "LoRA Library" });
  expect(lora.nextElementSibling).toBe(tab);
  expect(fetchDefaults).not.toHaveBeenCalled();

  fireEvent.click(tab);
  const shared = await screen.findByRole("combobox", { name: "Reference Views default" }) as HTMLSelectElement;
  expect(shared.value).toBe(model);
  const bare = screen.getByRole("combobox", { name: "Front, unclothed" }) as HTMLSelectElement;
  expect(bare.value).toBe("");
});


it("saves a separate Scene profile for a slash-containing Wiro model ID without changing the variant", async () => {
  const wiro = imageCatalogModelSchema.parse({
    id: "wiro/bytedance/seedream-5-5-uncensored-advanced",
    slug: "wiro/bytedance/seedream-5-5-uncensored-advanced", label: "Seedream Scene Fixture",
    description: "Seedream Scene Fixture", canGenerate: true, canEdit: true,
    availableWiroProfileTasks: ["variant", "scene"],
  });
  const variant = imageModelProfileSchema.parse({
    id: "my-variant", imageModelId: wiro.id, key: "variant-standard", label: "Original Variant",
    task: "variant", operation: "edit", promptStrategy: "instruction_edit",
  });
  const scene = imageModelProfileSchema.parse({
    id: "new-scene", imageModelId: wiro.id, key: "scene-standard", label: "Seedream Scene Profile",
    task: "scene", operation: "edit", promptStrategy: "instruction_edit",
  });
  mocks.list
    .mockResolvedValueOnce({ ok: true, data: { models: [wiro], profiles: [variant] } })
    .mockResolvedValue({ ok: true, data: { models: [wiro], profiles: [variant, scene] } });
  const savePath = "/api/admin/self/image-models/wiro%2Fbytedance%2Fseedream-5-5-uncensored-advanced/profiles";
  const fetchApi = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method !== "POST") return Response.json({ loras: [] });
    if (url !== savePath) return new Response(null, { status: 404 });
    return Response.json({ profile: scene }, { status: 201 });
  });
  vi.stubGlobal("fetch", fetchApi);
  render(<ImageModelsPage />);
  const row = await screen.findByRole("button", { name: /Seedream Scene Fixture/ });
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
  const formTask = within(screen.getByRole("dialog")).getByRole("combobox", { name: "Task" });
  expect(within(formTask).getAllByRole("option").map((option) => option.getAttribute("value"))).toEqual(["scene"]);
  expect((screen.getByRole("textbox", { name: "Key" }) as HTMLInputElement).value).toBe("scene-standard");
  fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
  expect(await screen.findByText("Seedream Scene Profile")).toBeTruthy();
  expect(screen.getByText("Original Variant")).toBeTruthy();
  expect(fetchApi).toHaveBeenCalledWith(savePath, expect.objectContaining({ method: "POST" }));
});

it("offers reviewed Wiro tasks for an endpoint without any saved profiles", async () => {
  const missingProfile = "Requires a compatible enabled task profile";
  const model = imageCatalogModelSchema.parse({
    id: "wiro/bytedance/seedream-5-5-advanced", slug: "wiro/bytedance/seedream-5-5-advanced",
    description: "Eligible Wiro Endpoint", label: "Eligible Wiro Endpoint", canGenerate: true, canEdit: true,
    availableWiroProfileTasks: ["item", "location", "chat_place", "chat_look"], workflows: { chatPlace: missingProfile },
  });
  mocks.list.mockResolvedValue({ ok: true, data: { models: [model], profiles: [] } });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ loras: [] })));

  render(<ImageModelsPage />);
  fireEvent.click(await screen.findByRole("button", { name: /Eligible Wiro Endpoint/ }));
  expect(screen.getByText(missingProfile)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
  const task = within(screen.getByRole("dialog")).getByRole("combobox", { name: "Task" });
  expect(within(task).getAllByRole("option").map((option) => option.getAttribute("value"))).toEqual(["item", "location", "chat_place", "chat_look"]);
  fireEvent.change(task, { target: { value: "chat_look" } });
  expect((screen.getByRole("textbox", { name: "Key" }) as HTMLInputElement).value).toBe("chat-look-standard");
  expect((screen.getByRole("combobox", { name: "Operation" }) as HTMLSelectElement).value).toBe("edit");
});
