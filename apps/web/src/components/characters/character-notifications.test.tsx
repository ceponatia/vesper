// @vitest-environment jsdom
// Regression for D-406: old failures stay available without becoming unread
// again after a reload, while a different account or character starts fresh.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyCharacterDraft } from "@/lib/client/api";
import type { CharacterMediaJob } from "@/lib/client/api";
import type { CharacterGeneration } from "./character-generation-record";

const mocks = vi.hoisted(() => ({
  jobs: [] as CharacterMediaJob[],
}));

vi.mock("./character-media-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./character-media-status")>();
  return {
    ...actual,
    useCharacterMediaStatus: () => ({
      jobs: mocks.jobs,
      active: false,
      error: null,
      loading: false,
      reload: vi.fn(),
    }),
  };
});

import { CharacterNotifications } from "./character-notifications";

const draft = emptyCharacterDraft();

function run(overrides: Partial<CharacterGeneration> = {}): CharacterGeneration {
  return {
    id: "forge-failure",
    ownerId: "owner",
    target: { kind: "character", id: "iris" },
    operation: "fill",
    scope: null,
    label: "missing character details",
    base: draft,
    creationStart: null,
    source: { authoringRevision: 1, imageId: null },
    status: "failed",
    result: null,
    error: "The Forge could not complete the profile.",
    errorCode: "provider_unavailable",
    retryOf: null,
    rootRunId: "forge-failure",
    persisted: true,
    proposal: { revision: 1, status: "unresolved", choices: {}, appliedDraft: null, undo: null },
    createdAt: "2026-11-23T20:00:00.000Z",
    startedAt: "2026-11-23T20:00:00.000Z",
    finishedAt: "2026-11-23T20:00:01.000Z",
    ...overrides,
  };
}

function mediaJob(id: string): CharacterMediaJob {
  return {
    id,
    operation: "reference_views",
    label: "Reference views",
    targets: ["front_full:clothed"],
    lifecycle: "failed",
    progress: { completed: 0, total: 1, failed: 1 },
    error: { code: "media_job.failed", message: "Reference views failed." },
    results: [],
    retry: { operation: "reference_views", targets: ["front_full:clothed"] },
    createdAt: "2026-11-23T20:00:00.000Z",
    startedAt: "2026-11-23T20:00:00.000Z",
    finishedAt: "2026-11-23T20:00:01.000Z",
  };
}

function props(records: readonly CharacterGeneration[] = [run()]) {
  return {
    ownerId: "owner",
    characterId: "iris",
    records,
    generationBlocked: false,
    generationUnavailable: false,
    onForgeRefresh: vi.fn().mockResolvedValue(true),
    onForgeRetry: vi.fn().mockResolvedValue(true),
    onForgeDismiss: vi.fn().mockResolvedValue(true),
    onMediaRetry: vi.fn(),
  };
}

afterEach(() => cleanup());

beforeEach(() => {
  localStorage.clear();
  mocks.jobs = [mediaJob("media-first")];
});

describe("character notification acknowledgments (D-406)", () => {
  it("keeps seen failures in recent activity across reloads and flags only later failures as unread", async () => {
    const firstProps = props();
    const first = render(<CharacterNotifications {...firstProps} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Character notifications, 2 unread" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Character notifications, 2 unread" }));
    expect(screen.getByText("Could not generate missing character details")).toBeTruthy();
    expect(screen.getByText("Reference views failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark all as seen" }));
    expect(screen.getByRole("button", { name: "Character notifications" })).toBeTruthy();
    first.unmount();

    const nextProps = props();
    const next = render(<CharacterNotifications {...nextProps} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Character notifications" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Character notifications" }));
    expect(screen.getByText("Could not generate missing character details")).toBeTruthy();
    expect(screen.queryAllByText("Unread")).toHaveLength(0);

    mocks.jobs = [mediaJob("media-first"), mediaJob("media-later")];
    next.rerender(<CharacterNotifications {...nextProps} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Character notifications, 1 unread" })).toBeTruthy());
  });

  it("scopes a persisted acknowledgement to the current owner and character and keeps media retry navigation explicit", async () => {
    const firstProps = props();
    render(<CharacterNotifications {...firstProps} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Character notifications, 2 unread" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Character notifications, 2 unread" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark all as seen" }));

    cleanup();
    const secondProps = { ...props(), ownerId: "another-owner" };
    render(<CharacterNotifications {...secondProps} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Character notifications, 2 unread" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Character notifications, 2 unread" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry from Portrait Studio → Reference views" }));
    expect(secondProps.onMediaRetry).toHaveBeenCalledOnce();

    cleanup();
    const thirdProps = { ...props(), characterId: "another-character" };
    render(<CharacterNotifications {...thirdProps} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Character notifications, 2 unread" })).toBeTruthy();
  });

  it("treats a refused retry of an acknowledged Forge run as a new unread occurrence", async () => {
    const firstProps = props();
    const view = render(<CharacterNotifications {...firstProps} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Character notifications, 2 unread" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Character notifications, 2 unread" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark all as seen" }));

    mocks.jobs = [];
    const retryProps = props([run({ retryFailureId: "retry-request-id" })]);
    view.rerender(<CharacterNotifications {...retryProps} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Character notifications, 1 unread" })).toBeTruthy());
  });
});
