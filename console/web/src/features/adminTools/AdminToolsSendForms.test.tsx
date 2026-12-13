import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { adminApi } from "../../api/admin";
import { AdminToolsPanel } from "./AdminToolsPanel";

vi.mock("../../api/admin", () => ({ adminApi: {
  broadcast: vi.fn(), mapChat: vi.fn(),
  history: vi.fn(async () => ({ stdout: "" })),
  characterTransferSettings: vi.fn(async () => { throw new Error("not under test"); }),
  messageOfTheDay: vi.fn(async () => ({ settings: { enabled: false, title: "", message: "", deliveryMode: "login" }, status: {} })),
  playerAnnouncements: vi.fn(async () => ({ settings: { joinEnabled: false, joinMessage: "", leaveEnabled: false, leaveMessage: "" } }))
} }));
vi.mock("../../api/setup", () => ({ setupApi: { task: vi.fn() } }));
vi.mock("../../api/players", () => ({ playersApi: { listAll: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("../../api/liveMap", () => ({ liveMapApi: { services: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("../../api/maps", () => ({ mapsApi: { deferredRestartPending: vi.fn(async () => ({ pending: false })) } }));
vi.mock("../../api/server", () => ({ serverApi: {
  restartSchedule: vi.fn(async () => ({})),
  restartQueue: vi.fn(async () => ({ state: { entries: [] }, settings: { defaultCountdownMinutes: 5, broadcastCheckpoints: [] } })),
  ipChangeRestart: vi.fn(async () => ({})), shutdownProtection: vi.fn(async () => ({}))
} }));

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.mocked(adminApi.history).mockResolvedValue({ stdout: "" } as never);
});

async function openBroadcasts() {
  render(<AdminToolsPanel onError={vi.fn()} confirmAction={vi.fn(async () => true)} />);
  fireEvent.click(await screen.findByRole("button", { name: /Broadcasts/ }));
  return {
    title: screen.getByLabelText("Broadcast Title") as HTMLInputElement,
    body: screen.getByLabelText("Broadcast Body") as HTMLTextAreaElement,
    duration: screen.getByLabelText("Duration Seconds") as HTMLInputElement,
    send: screen.getByRole("button", { name: "Send Broadcast" }) as HTMLButtonElement,
    chat: screen.getByPlaceholderText("Message shown in this map chat") as HTMLTextAreaElement,
    sendChat: screen.getByRole("button", { name: "Send Message" }) as HTMLButtonElement
  };
}

describe("Admin Tools broadcast form (1581)", () => {
  it("sends one request when Send Broadcast is clicked twice before the first finishes", async () => {
    const pending = deferred();
    vi.mocked(adminApi.broadcast).mockReturnValue(pending.promise as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.title, { target: { value: "Maintenance" } });
    fireEvent.change(ui.body, { target: { value: "Restart in 5 minutes" } });
    fireEvent.click(ui.send);
    fireEvent.click(ui.send);
    expect(adminApi.broadcast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(ui.send).toBeDisabled());
    pending.resolve({});
    await waitFor(() => expect(ui.send).toBeEnabled());
    expect(adminApi.broadcast).toHaveBeenCalledTimes(1);
  });

  it("clears the form after a successful send and re-enables the button", async () => {
    vi.mocked(adminApi.broadcast).mockResolvedValue({} as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.title, { target: { value: "Maintenance" } });
    fireEvent.change(ui.body, { target: { value: "Restart in 5 minutes" } });
    fireEvent.change(ui.duration, { target: { value: "90" } });
    fireEvent.click(ui.send);
    await screen.findByText(/Broadcast message was sent successfully/i);
    expect(adminApi.broadcast).toHaveBeenCalledWith("Maintenance", "Restart in 5 minutes", 90);
    expect(ui.title.value).toBe("");
    expect(ui.body.value).toBe("");
    expect(ui.duration.value).toBe("30");
    expect(ui.send).toBeEnabled();
  });

  it("keeps everything the operator typed when the send fails, so it can be retried", async () => {
    vi.mocked(adminApi.broadcast).mockRejectedValue(new Error("Director is unreachable"));
    const ui = await openBroadcasts();
    fireEvent.change(ui.title, { target: { value: "Maintenance" } });
    fireEvent.change(ui.body, { target: { value: "Restart in 5 minutes" } });
    fireEvent.change(ui.duration, { target: { value: "90" } });
    fireEvent.click(ui.send);
    await screen.findByText(/Director is unreachable/i);
    expect(ui.title.value).toBe("Maintenance");
    expect(ui.body.value).toBe("Restart in 5 minutes");
    expect(ui.duration.value).toBe("90");
    expect(ui.send).toBeEnabled();
  });

  it("does not report a delivered broadcast as failed when only the history refresh fails", async () => {
    vi.mocked(adminApi.broadcast).mockResolvedValue({} as never);
    const ui = await openBroadcasts();
    vi.mocked(adminApi.history).mockRejectedValue(new Error("history unavailable"));
    fireEvent.change(ui.body, { target: { value: "Restart in 5 minutes" } });
    fireEvent.click(ui.send);
    await screen.findByText(/Broadcast message was sent successfully/i);
    expect(screen.queryByText(/history unavailable/i)).toBeNull();
    expect(ui.body.value).toBe("");
  });

  it("keeps text the operator types into the form while the send is still running", async () => {
    const pending = deferred();
    vi.mocked(adminApi.broadcast).mockReturnValue(pending.promise as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.body, { target: { value: "First message" } });
    fireEvent.click(ui.send);
    fireEvent.change(ui.body, { target: { value: "Second message, started early" } });
    pending.resolve({});
    await screen.findByText(/Broadcast message was sent successfully/i);
    expect(adminApi.broadcast).toHaveBeenCalledWith("", "First message", 30);
    expect(ui.body.value).toBe("Second message, started early");
  });
});

describe("Admin Tools map chat form (1581)", () => {
  it("sends one request when Send Message is clicked twice before the first finishes", async () => {
    const pending = deferred();
    vi.mocked(adminApi.mapChat).mockReturnValue(pending.promise as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    fireEvent.click(ui.sendChat);
    fireEvent.click(ui.sendChat);
    expect(adminApi.mapChat).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(ui.sendChat).toBeDisabled());
    pending.resolve({});
    await waitFor(() => expect(ui.sendChat).toBeEnabled());
    expect(adminApi.mapChat).toHaveBeenCalledTimes(1);
  });

  it("clears the message after a successful send", async () => {
    vi.mocked(adminApi.mapChat).mockResolvedValue({} as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    fireEvent.click(ui.sendChat);
    await screen.findByText(/Map chat message was sent successfully/i);
    expect(adminApi.mapChat).toHaveBeenCalledWith("HaggaBasin", 0, "Storm incoming");
    expect(ui.chat.value).toBe("");
  });

  it("keeps the message when the send fails", async () => {
    vi.mocked(adminApi.mapChat).mockRejectedValue(new Error("Chat relay is down"));
    const ui = await openBroadcasts();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    fireEvent.click(ui.sendChat);
    await screen.findByText(/Chat relay is down/i);
    expect(ui.chat.value).toBe("Storm incoming");
    expect(ui.sendChat).toBeEnabled();
  });

  it("does not block a broadcast while a map chat message is still sending", async () => {
    const pending = deferred();
    vi.mocked(adminApi.mapChat).mockReturnValue(pending.promise as never);
    vi.mocked(adminApi.broadcast).mockResolvedValue({} as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    fireEvent.change(ui.body, { target: { value: "Restart soon" } });
    fireEvent.click(ui.sendChat);
    fireEvent.click(ui.send);
    await waitFor(() => expect(adminApi.broadcast).toHaveBeenCalledTimes(1));
    pending.resolve({});
  });
});
