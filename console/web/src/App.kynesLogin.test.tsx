import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { kynesMapEnabled, setKynesMapEnabled } from "./features/liveMap/kynes/kynesSetting";

afterEach(() => {
  vi.unstubAllGlobals();
  setKynesMapEnabled(false);
});

// Before the login the Console says only its name and version, so the setting first comes with the login's answer.
it("the Live Map knows after a login, without a reload, that the Kynes map is on", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation((input: string | URL | Request) => {
    const path = String(input instanceof Request ? input.url : input);
    const body = path.includes("/api/auth/state") ? { authenticated: false, csrfToken: null, config: { version: "1.4.84" } }
      : path.includes("/api/auth/login") ? { authenticated: true, csrfToken: "csrf", config: { port: 8088, kynesMap: true } }
        : path.includes("/api/setup/state") ? { files: { complete: true }, config: {} }
          : { rows: [], totalCount: 0 };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  }));
  const { container } = render(<App />);
  await waitFor(() => expect(container.querySelector('input[type="password"]')).not.toBeNull());
  const password = container.querySelector('input[type="password"]') as HTMLInputElement;
  fireEvent.change(password, { target: { value: "invented" } });
  expect(kynesMapEnabled()).toBe(false);
  fireEvent.submit(password.closest("form") as HTMLFormElement);
  await waitFor(() => expect(kynesMapEnabled()).toBe(true));
  expect(await screen.findByRole("button", { name: "Live Map" })).toBeInTheDocument();
});
