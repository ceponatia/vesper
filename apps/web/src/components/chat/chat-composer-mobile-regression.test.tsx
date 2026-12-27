// @vitest-environment jsdom
// Regression for #709: compact composition must retain drafts, photos and reply controls.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLines, type ChatActivityView } from "@/contracts/turns/chat-intimate";
import { ChatComposer } from "./chat-composer";

const mocks = vi.hoisted(() => ({ upload: vi.fn(), read: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/client/api", () => ({ chatsApi: { uploadAttachment: mocks.upload } }));
vi.mock("./attachment-file", () => ({ fileToAttachmentDataUrl: mocks.read }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ push: mocks.toast }) }));
vi.mock("@/components/ui/entity-image", () => {
  function EntityImage({ alt }: { alt: string }) {
    return <span role="img" aria-label={alt} />;
  }
  return { EntityImage };
});

type Props = ComponentProps<typeof ChatComposer>;
type HarnessProps = Partial<Pick<Props, "isMobile" | "archived" | "ready" | "canStop" | "canAttachPhotos" | "sending" | "stopping" | "isCurrent" | "send" | "stopReply" | "openRemember" | "activity" | "activityBusy" | "attachBusy">> & {
  initialInput?: string;
  initialAttachments?: string[];
  onSendDraft?: (draft: string) => void;
};

// Only the controlled draft lives in this harness; action guards remain in production.
function ComposerHarness({ initialInput = "", initialAttachments = [], onSendDraft, ...overrides }: HarnessProps) {
  const attachInputRef = useRef<HTMLInputElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const [input, setInput] = useState(initialInput);
  const [attachments, setAttachments] = useState(initialAttachments);
  const [oocActive, setOocActive] = useState(false);
  const [narratorMode, setNarratorMode] = useState(false);
  const [attachBusy, setAttachBusy] = useState(false);
  return <ChatComposer
    isMobile attachInputRef={attachInputRef} composerInputRef={composerInputRef}
    chatId="chat-709" isCurrent={() => true} who="Iris" ready archived={false}
    input={input} setInput={setInput} attachments={attachments} setAttachments={setAttachments}
    oocActive={oocActive} setOocActive={setOocActive} narratorMode={narratorMode} setNarratorMode={setNarratorMode}
    attachBusy={attachBusy} setAttachBusy={setAttachBusy} sending={false} stopping={false}
    canAttachPhotos canStop send={async () => onSendDraft?.(input)} stopReply={async () => {}} openRemember={() => {}}
    {...overrides}
  />;
}

function textarea() {
  const node = screen.getByRole("textbox");
  if (!(node instanceof HTMLTextAreaElement)) throw new Error("missing composer textarea");
  return node;
}
function fileInput(container: HTMLElement) {
  const node = container.querySelector('input[type="file"]');
  if (!(node instanceof HTMLInputElement)) throw new Error("missing attachment input");
  return node;
}

beforeEach(() => {
  mocks.upload.mockReset();
  mocks.read.mockReset();
  mocks.toast.mockReset();
  mocks.read.mockResolvedValue("data:image/png;base64,photo");
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
});

describe("activity choices in the composer", () => {
  const activity = {
    status: "conditional",
    condition: "privacy",
    choices: ["pause", "stop"],
    focus: "sniff",
  } satisfies ChatActivityView;

  function openChoices() {
    const summary = screen.getByText("Activity choices").closest("summary");
    if (!summary) throw new Error("missing activity disclosure summary");
    fireEvent.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
  }

  it.each([
    { isMobile: true, withActivity: false },
    { isMobile: false, withActivity: false },
    { isMobile: true, withActivity: true },
    { isMobile: false, withActivity: true },
  ])("sends typed player lines without opening Activity (mobile=$isMobile, choices=$withActivity)", ({ isMobile, withActivity }) => {
    const onSendDraft = vi.fn<(draft: string) => void>();
    const stopReply = vi.fn(async () => {});
    render(<ComposerHarness
      isMobile={isMobile}
      activity={withActivity ? activity : undefined}
      onSendDraft={onSendDraft}
      stopReply={stopReply}
    />);
    const lines = ["I like feet.", "The credits roll.", "Yes, please.", "I lean in to smell your feet.", "Please stop."];
    for (const [index, line] of lines.entries()) {
      fireEvent.change(textarea(), { target: { value: line } });
      expect(onSendDraft).toHaveBeenCalledTimes(index);

      const sendButton = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
      expect(sendButton.disabled).toBe(false);
      if (isMobile) fireEvent.click(sendButton);
      else fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(onSendDraft).toHaveBeenNthCalledWith(index + 1, line);
      const disclosureLabel = screen.queryByText("Activity choices");
      if (withActivity) expect(disclosureLabel?.closest("details")?.open).toBe(false);
      else expect(disclosureLabel).toBeNull();
    }
    expect(onSendDraft).toHaveBeenCalledTimes(lines.length);
    expect(stopReply).not.toHaveBeenCalled();
  });

  it.each([true, false])("sends the same final text for an edited Activity draft and a typed draft (mobile=%s)", (isMobile) => {
    const onSendDraft = vi.fn<(draft: string) => void>();
    render(<ComposerHarness activity={activity} isMobile={isMobile} onSendDraft={onSendDraft} />);
    const line = "Please stop.";
    fireEvent.change(textarea(), { target: { value: line } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    fireEvent.change(textarea(), { target: { value: "" } });
    openChoices();
    fireEvent.click(screen.getByRole("button", { name: "Withdraw from the activity" }));
    expect(textarea().value).toBe(activityLines.stop);
    fireEvent.change(textarea(), { target: { value: line } });
    expect(onSendDraft).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(onSendDraft.mock.calls).toEqual([[line], [line]]);
  });

  it.each([true, false])("stages an exact withdrawal line for the normal Send control (mobile=%s)", (isMobile) => {
    const send = vi.fn(async () => {});
    const stopReply = vi.fn(async () => {});
    render(<ComposerHarness activity={activity} isMobile={isMobile} send={send} stopReply={stopReply} />);
    expect(screen.getByText("Activity choices").closest("details")?.open).toBe(false);
    expect(screen.getByRole("status").closest("summary")?.textContent).toContain("They want some privacy first.");
    openChoices();
    expect(screen.queryByRole("button", { name: "Agree to the offer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Withdraw from the activity" }));
    expect(textarea().value).toBe(activityLines.stop);
    expect(send).not.toHaveBeenCalled();
    expect(stopReply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(send).toHaveBeenCalledOnce();
    expect(stopReply).not.toHaveBeenCalled();
  });

  it("preserves drafts and blocks staging during reply, projection refresh, and photo upload", () => {
    const stopReply = vi.fn(async () => {});
    const view = render(<ComposerHarness activity={activity} initialInput="My unsent draft" stopReply={stopReply} />);
    openChoices();
    const withdraw = () => screen.getByRole("button", { name: "Withdraw from the activity" }) as HTMLButtonElement;
    expect(withdraw().disabled).toBe(true);
    fireEvent.click(withdraw());
    expect(textarea().value).toBe("My unsent draft");
    fireEvent.change(textarea(), { target: { value: "" } });
    expect(withdraw().disabled).toBe(false);

    view.rerender(<ComposerHarness activity={activity} sending stopReply={stopReply} />);
    expect(withdraw().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stopReply).toHaveBeenCalledOnce();
    view.rerender(<ComposerHarness activity={activity} activityBusy />);
    expect(withdraw().disabled).toBe(true);
    view.rerender(<ComposerHarness activity={activity} attachBusy />);
    expect(withdraw().disabled).toBe(true);
    expect(textarea().value).toBe("");
  });

  it("only shows choices for the player outside of OOC, archives, and photo drafts", () => {
    const view = render(<ComposerHarness activity={activity} isMobile={false} />);
    expect(screen.getByText("Activity choices")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "You" }));
    expect(screen.queryByText("Activity choices")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Narrator" }));
    fireEvent.change(textarea(), { target: { value: "((Aside" } });
    expect(screen.queryByText("Activity choices")).toBeNull();
    fireEvent.change(textarea(), { target: { value: "" } });
    expect(screen.getByText("Activity choices")).toBeTruthy();
    view.rerender(<ComposerHarness activity={activity} archived />);
    expect(screen.queryByText("Activity choices")).toBeNull();
    view.unmount();

    render(<ComposerHarness activity={activity} initialAttachments={["photo-1"]} />);
    expect(screen.queryByText("Activity choices")).toBeNull();
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("compact composer (#709)", () => {
  it("keeps a long draft and staged photo when switching between phone and desktop controls", () => {
    const draft = "A long message\n".repeat(80);
    const view = render(<ComposerHarness initialInput={draft} initialAttachments={["photo-1"]} />);
    const input = textarea();
    input.focus();
    input.setSelectionRange(7, 12);
    expect(input.value).toBe(draft);
    expect(input.rows).toBe(1);
    expect(input.style.minHeight).toBe("44px");
    expect(input.style.maxHeight).toContain("dvh");
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "You" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Attach a photo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remember this…" })).toBeNull();
    view.rerender(<ComposerHarness isMobile={false} />);
    expect(textarea()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(7);
    expect(input.selectionEnd).toBe(12);
    expect(textarea().value).toBe(draft);
    expect(textarea().rows).toBe(2);
    expect(textarea().style.maxHeight).toBe("");
    expect(screen.getByRole("img", { name: "Photo to send" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "You" }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<ComposerHarness />);
    expect(textarea()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(7);
    expect(input.selectionEnd).toBe(12);
    expect(textarea().value).toBe(draft);
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    expect(screen.queryByRole("img", { name: "Photo to send" })).toBeNull();
    expect(textarea().value).toBe(draft);
  });

  it("preserves Enter send, Shift+Enter editing and paired OOC caret assistance", () => {
    const send = vi.fn(async () => {});
    const requestFrame = vi.fn<typeof requestAnimationFrame>().mockReturnValue(1);
    vi.stubGlobal("requestAnimationFrame", requestFrame);

    function flushCaretFrame() {
      expect(requestFrame).toHaveBeenCalledOnce();
      const frame = requestFrame.mock.lastCall?.[0];
      if (!frame) throw new Error("missing composer caret frame");
      requestFrame.mockClear();
      // The frame moves the DOM caret immediately and also schedules a React
      // badge update. Flush both before checking that they agree.
      act(() => frame(0));
    }

    render(<ComposerHarness send={send} initialInput="Hello" />);
    fireEvent.keyDown(textarea(), { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).toHaveBeenCalledOnce();
    fireEvent.change(textarea(), { target: { value: "(" } });
    textarea().setSelectionRange(1, 1);
    fireEvent.keyDown(textarea(), { key: "(" });
    flushCaretFrame();
    expect(textarea().value).toBe("(())");
    expect(textarea().selectionStart).toBe(2);
    expect(textarea().selectionEnd).toBe(2);
    expect(screen.getByText("OOC")).toBeTruthy();
    fireEvent.keyDown(textarea(), { key: "Backspace" });
    flushCaretFrame();
    expect(textarea().value).toBe("(");
    expect(textarea().selectionStart).toBe(1);
    expect(textarea().selectionEnd).toBe(1);
    expect(screen.queryByText("OOC")).toBeNull();
  });

  it("keeps desktop narrator and remember actions with photo restrictions", () => {
    const remember = vi.fn();
    render(<ComposerHarness isMobile={false} openRemember={remember} initialInput="The rain begins." />);
    fireEvent.click(screen.getByRole("button", { name: "You" }));
    expect(screen.getByRole("button", { name: "Narrator" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("textbox", { name: "Narrate the story" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Attach a photo" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remember this…" }));
    expect(remember).toHaveBeenCalledWith("");
    fireEvent.click(screen.getByRole("button", { name: "Narrator" }));
    expect(textarea().value).toBe("The rain begins.");
  });

  it.each([true, false])("offers only the supported reply control when canStop=%s", (canStop) => {
    const stopReply = vi.fn(async () => {});
    const view = render(<ComposerHarness sending canStop={canStop} stopReply={stopReply} />);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    if (canStop) {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(stopReply).toHaveBeenCalledOnce();
      view.rerender(<ComposerHarness sending stopping canStop stopReply={stopReply} />);
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(stopReply).toHaveBeenCalledOnce();
    } else {
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect((screen.getByRole("button", { name: "Replying…" }) as HTMLButtonElement).disabled).toBe(true);
      expect(stopReply).not.toHaveBeenCalled();
    }
  });

  it("disables sending blank or archived drafts while allowing a photo-only message", () => {
    const view = render(<ComposerHarness initialInput="  " />);
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    view.unmount();
    const photos = render(<ComposerHarness initialAttachments={["photo-1"]} />);
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
    photos.rerender(<ComposerHarness archived />);
    expect(textarea().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("retains the mobile file picker and allows picking the same photo again up to four", async () => {
    let uploaded = 0;
    mocks.upload.mockImplementation(async () => ({ ok: true, data: { id: `photo-${++uploaded}` } }));
    const view = render(<ComposerHarness />);
    const picker = fileInput(view.container);
    const file = new File(["image"], "photo.png", { type: "image/png" });
    for (let count = 1; count <= 4; count++) {
      fireEvent.change(picker, { target: { files: [file] } });
      await waitFor(() => expect(screen.getAllByRole("img", { name: "Photo to send" })).toHaveLength(count));
      await waitFor(() => expect(screen.queryByText("Uploading…")).toBeNull());
      expect(picker.value).toBe("");
    }
    fireEvent.change(picker, { target: { files: [file] } });
    expect(mocks.upload).toHaveBeenCalledTimes(4);
    expect(screen.getAllByRole("img", { name: "Photo to send" })).toHaveLength(4);
  });

  it("does not stage an upload that completes after this conversation stops being current", async () => {
    let resolveUpload: ((result: unknown) => void) | undefined;
    mocks.upload.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    let current = true;
    const view = render(<ComposerHarness isCurrent={() => current} />);
    fireEvent.change(fileInput(view.container), { target: { files: [new File(["image"], "photo.png", { type: "image/png" })] } });
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
    current = false;
    if (!resolveUpload) throw new Error("upload did not begin");
    const settleUpload = resolveUpload;
    const uploadPromise = mocks.upload.mock.results[0]?.value;
    await act(async () => {
      settleUpload({ ok: true, data: { id: "stale-photo" } });
      await uploadPromise;
    });
    expect(screen.queryByRole("img", { name: "Photo to send" })).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
