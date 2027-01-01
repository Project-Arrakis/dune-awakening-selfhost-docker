import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";

const answered = vi.hoisted(() => vi.fn());
vi.mock("./features/liveMap/kynes/LiveMapEntry", () => ({
  LiveMapEntry: ({ confirmAction }: { confirmAction: (message: string, options: object) => Promise<boolean> }) =>
    <button onClick={() => void confirmAction("Move this player?", { confirmLabel: "Teleport", confirmAfterMs: 60_000 }).then(answered)}>Pick a place</button>
}));

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

// The Live Map asks for the wait, the shared dialog keeps it: the app stands between them and must hand it on.
it("the app hands the wait of a confirm dialog on to the dialog", async () => {
  window.sessionStorage.setItem("dune-console:active-tab", "Live Map");
  vi.stubGlobal("fetch", vi.fn().mockImplementation((input: string | URL | Request) => {
    const path = String(input instanceof Request ? input.url : input);
    const body = path.includes("/api/auth/state") ? { authenticated: true, csrfToken: "csrf", config: {} }
      : path.includes("/api/auth/me") ? { user: { id: "o1", username: "o", displayName: "O", tier: "owner", guildId: "" }, allowedActions: ["*"], secondFactorEnrolled: true }
        : path.includes("/api/server/status") ? { ok: true, data: { summary: { overall: "READY", title: "Test Server" }, gameServers: [] } }
          : path.includes("/api/setup/state") ? { files: { complete: true }, config: {} }
            : { rows: [], totalCount: 0 };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  }));
  render(<App />);
  fireEvent.click(await screen.findByText("Pick a place"));
  const confirm = await screen.findByRole("button", { name: "Teleport" });
  expect(confirm).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(confirm);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(answered).not.toHaveBeenCalled();
});
