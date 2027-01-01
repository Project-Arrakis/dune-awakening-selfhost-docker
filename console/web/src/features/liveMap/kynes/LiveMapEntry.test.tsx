import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { LiveMapEntry } from "./LiveMapEntry";
import { setKynesMapEnabled } from "./kynesSetting";

const loaded = vi.hoisted(() => vi.fn());
vi.mock("../LiveMapPanel", () => ({ LiveMapPanel: () => <p>today's map</p> }));
vi.mock("./KynesMapPanel", () => { loaded(); return { KynesMapPanel: () => <p>the Kynes map</p> }; });

const props = { onError: vi.fn(), confirmAction: vi.fn(), waitForTask: vi.fn(), taskTechnicalDetails: vi.fn(), onOpenBase: vi.fn(), onOpenVehicle: vi.fn() };

// The panel brings its own style sheet: a Live Map without the setting loads neither.
it("loads the Kynes map only where the setting is on", async () => {
  setKynesMapEnabled(false);
  const view = render(<LiveMapEntry {...props} />);
  expect(screen.getByText("today's map")).toBeInTheDocument();
  await new Promise((done) => setTimeout(done, 20));
  expect(loaded).not.toHaveBeenCalled();
  view.unmount();
  setKynesMapEnabled(true);
  render(<LiveMapEntry {...props} />);
  expect(await screen.findByText("the Kynes map")).toBeInTheDocument();
  expect(loaded).toHaveBeenCalledTimes(1);
});
