import { describe, expect, it, vi } from "vitest";
import { nextTurn } from "./nextTurn";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("nextTurn", () => {
  it("runs later, once, and not while the caller is still at work", async () => {
    const run = vi.fn();
    nextTurn(run);
    expect(run).not.toHaveBeenCalled();
    await pause();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run once it is called off", async () => {
    const run = vi.fn();
    nextTurn(run)();
    await pause();
    expect(run).not.toHaveBeenCalled();
  });

  it("uses no timer, which a browser holds back some milliseconds each time and a second in a hidden tab", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const done = new Promise<void>((resolve) => nextTurn(resolve));
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    await done;
  });
});
