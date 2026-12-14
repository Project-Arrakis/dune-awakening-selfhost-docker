import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { adminApi } from "../../api/admin";
import { playersApi } from "../../api/players";
import { liveMapApi } from "../../api/liveMap";
import { mapsApi } from "../../api/maps";
import { serverApi } from "../../api/server";
import { AdminToolsPanel } from "./AdminToolsPanel";

// Any API the panel loads on mount fails unless a test sets it; the panel treats that as unavailable.
function apiStub() {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  return new Proxy(fns, { get: (target, key: string) => (target[key] ??= vi.fn(async () => { throw new Error("not stubbed"); })) });
}
vi.mock("../../api/admin", () => ({ adminApi: apiStub() }));
vi.mock("../../api/players", () => ({ playersApi: apiStub() }));
vi.mock("../../api/liveMap", () => ({ liveMapApi: apiStub() }));
vi.mock("../../api/maps", () => ({ mapsApi: apiStub() }));
vi.mock("../../api/server", () => ({ serverApi: apiStub() }));
vi.mock("../../api/setup", () => ({ setupApi: apiStub() }));

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  sessionStorage.clear();
  vi.mocked(adminApi.history).mockResolvedValue({ stdout: "" } as never);
  vi.mocked(adminApi.messageOfTheDay).mockResolvedValue({ settings: { enabled: false, title: "", message: "", deliveryMode: "login" }, status: {} } as never);
  vi.mocked(adminApi.playerAnnouncements).mockResolvedValue({ settings: { joinEnabled: false, joinMessage: "", leaveEnabled: false, leaveMessage: "" } } as never);
  vi.mocked(playersApi.listAll).mockResolvedValue({ rows: [] } as never);
  vi.mocked(liveMapApi.services).mockResolvedValue({ rows: [] } as never);
  vi.mocked(mapsApi.deferredRestartPending).mockResolvedValue({ pending: false } as never);
  vi.mocked(serverApi.restartQueue).mockResolvedValue({ state: { entries: [] }, settings: { defaultCountdownMinutes: 5, broadcastCheckpoints: [] } } as never);
});

// The Send Now form shows either the broadcast fields or the map chat fields, so the fields are looked up
// on use and the helper switches between the two with the radio.
async function openBroadcasts(confirmAction = vi.fn(async () => true)) {
  render(<AdminToolsPanel onError={vi.fn()} confirmAction={confirmAction} />);
  fireEvent.click(await screen.findByRole("button", { name: /Broadcasts/ }));
  const group = () => document.getElementById("live-tools-broadcasts")!;
  return {
    showChat: () => fireEvent.click(within(group()).getByRole("radio", { name: "Map Chat" })),
    showBroadcast: () => fireEvent.click(within(group()).getByRole("radio", { name: "Server Broadcast" })),
    get title() { return screen.getByLabelText("Broadcast Title") as HTMLInputElement; },
    get body() { return screen.getByLabelText("Broadcast Body") as HTMLTextAreaElement; },
    get duration() { return screen.getByLabelText("Duration Seconds") as HTMLInputElement; },
    get send() { return screen.getByRole("button", { name: "Send Broadcast" }) as HTMLButtonElement; },
    get chat() { return screen.getByPlaceholderText("Message shown in this map chat") as HTMLTextAreaElement; },
    get sendChat() { return screen.getByRole("button", { name: "Send Message" }) as HTMLButtonElement; }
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
    ui.showChat();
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
    ui.showChat();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    fireEvent.click(ui.sendChat);
    await screen.findByText(/Map chat message was sent successfully/i);
    expect(adminApi.mapChat).toHaveBeenCalledWith("HaggaBasin", 0, "Storm incoming");
    expect(ui.chat.value).toBe("");
  });

  it("keeps the message when the send fails", async () => {
    vi.mocked(adminApi.mapChat).mockRejectedValue(new Error("Chat relay is down"));
    const ui = await openBroadcasts();
    ui.showChat();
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
    ui.showChat();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    fireEvent.click(ui.sendChat);
    ui.showBroadcast();
    fireEvent.change(ui.body, { target: { value: "Restart soon" } });
    fireEvent.click(ui.send);
    await waitFor(() => expect(adminApi.broadcast).toHaveBeenCalledTimes(1));
    pending.resolve({});
  });
});

describe("Admin Tools one-request-per-action guard (1581)", () => {
  it("drops a second Send Broadcast that arrives before React has re-rendered the button as disabled", async () => {
    const pending = deferred();
    vi.mocked(adminApi.broadcast).mockReturnValue(pending.promise as never);
    const ui = await openBroadcasts();
    fireEvent.change(ui.body, { target: { value: "Restart in 5 minutes" } });
    act(() => { ui.send.click(); ui.send.click(); });
    expect(adminApi.broadcast).toHaveBeenCalledTimes(1);
    pending.resolve({});
    await screen.findByText(/Broadcast message was sent successfully/i);
  });

  it("drops a second Send Message that arrives in the same tick", async () => {
    const pending = deferred();
    vi.mocked(adminApi.mapChat).mockReturnValue(pending.promise as never);
    const ui = await openBroadcasts();
    ui.showChat();
    fireEvent.change(ui.chat, { target: { value: "Storm incoming" } });
    act(() => { ui.sendChat.click(); ui.sendChat.click(); });
    expect(adminApi.mapChat).toHaveBeenCalledTimes(1);
    pending.resolve({});
    await screen.findByText(/Map chat message was sent successfully/i);
  });

  it("disables Kick All while Hydrate All runs, so a confirmed kick is never silently dropped", async () => {
    const pending = deferred();
    vi.mocked(playersApi.online).mockResolvedValue({ rows: [{ action_player_id: "p1" }] } as never);
    vi.mocked(playersApi.giveItems).mockReturnValue(pending.promise as never);
    const confirmAction = vi.fn(async () => true);
    await openBroadcasts(confirmAction);
    fireEvent.click(await screen.findByRole("button", { name: "Private Messages" }));
    const hydrate = screen.getByRole("button", { name: "Hydrate All" }) as HTMLButtonElement;
    const kick = screen.getByRole("button", { name: "Kick All" }) as HTMLButtonElement;
    fireEvent.click(hydrate);
    await waitFor(() => expect(kick).toBeDisabled());
    expect(hydrate).toBeDisabled();
    expect(confirmAction).toHaveBeenCalledTimes(1);
    pending.resolve({ ok: true });
    await waitFor(() => expect(kick).toBeEnabled());
  });

  it("takes the global action key before the online-player lookup, so a second global action cannot reach its confirmation", async () => {
    const lookup = deferred();
    vi.mocked(playersApi.online).mockReturnValue(lookup.promise as never);
    vi.mocked(playersApi.giveItems).mockResolvedValue({ ok: true } as never);
    const confirmAction = vi.fn(async () => true);
    await openBroadcasts(confirmAction);
    fireEvent.click(await screen.findByRole("button", { name: "Private Messages" }));
    const hydrate = screen.getByRole("button", { name: "Hydrate All" }) as HTMLButtonElement;
    const kick = screen.getByRole("button", { name: "Kick All" }) as HTMLButtonElement;
    fireEvent.click(hydrate);
    await waitFor(() => expect(kick).toBeDisabled());
    act(() => { kick.click(); });
    expect(playersApi.online).toHaveBeenCalledTimes(1);
    await act(async () => { lookup.resolve({ rows: [{ action_player_id: "p1" }] }); });
    await waitFor(() => expect(playersApi.giveItems).toHaveBeenCalledTimes(1));
    expect(confirmAction).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(kick).toBeEnabled());
  });

  it("frees the global action key when the lookup fails, finds nobody online or the confirmation is declined", async () => {
    const confirmAction = vi.fn(async () => false);
    vi.mocked(playersApi.online)
      .mockRejectedValueOnce(new Error("lookup failed"))
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValue({ rows: [{ action_player_id: "p1" }] } as never);
    await openBroadcasts(confirmAction);
    fireEvent.click(await screen.findByRole("button", { name: "Private Messages" }));
    const hydrate = screen.getByRole("button", { name: "Hydrate All" }) as HTMLButtonElement;
    const kick = screen.getByRole("button", { name: "Kick All" }) as HTMLButtonElement;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fireEvent.click(hydrate);
      await waitFor(() => expect(playersApi.online).toHaveBeenCalledTimes(attempt + 1));
      await waitFor(() => expect(hydrate).toBeEnabled());
      expect(kick).toBeEnabled();
    }
    expect(playersApi.giveItems).not.toHaveBeenCalled();
  });

  it("does not flip the MOTD switch while a MOTD save is running", async () => {
    const pending = deferred();
    vi.mocked(adminApi.saveMessageOfTheDay).mockReturnValue(pending.promise as never);
    await openBroadcasts();
    fireEvent.click(await screen.findByRole("button", { name: /Announcements/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Message of the Day/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Welcome" } });
    fireEvent.click(screen.getByRole("button", { name: "Save MOTD" }));
    const motdSwitch = screen.getByRole("checkbox", { name: "Message of the Day" }) as HTMLInputElement;
    await waitFor(() => expect(motdSwitch).toBeDisabled());
    expect(screen.getByRole("button", { name: "Save MOTD" })).toBeDisabled();
    pending.resolve({ settings: { enabled: false, title: "", message: "Welcome", deliveryMode: "login" }, status: {} });
    await waitFor(() => expect(motdSwitch).toBeEnabled());
    expect(adminApi.saveMessageOfTheDay).toHaveBeenCalledTimes(1);
  });
});
