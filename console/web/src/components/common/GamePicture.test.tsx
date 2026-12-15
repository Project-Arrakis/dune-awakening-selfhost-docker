import { useLayoutEffect, useRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GAME_PICTURE_FALLBACK, GamePicture } from "./GamePicture";

const shown = () => screen.getByTestId("holder").querySelector("img") as HTMLImageElement;

// Fires the picture's error event in the layout phase of the commit that mounts it, which is the
// window a real load error can land in: after the picture is in the page, before the commit's
// passive effects have run. (A render only leaves that window open when it is slow or yields to the
// browser, so a test that waits for the page and then fires the event only sometimes lands in it.)
function FailsAsItMounts({ src }: { src: string }) {
  const holder = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    holder.current?.querySelector("img")?.dispatchEvent(new Event("error"));
  }, []);
  return <div ref={holder} data-testid="holder"><GamePicture src={src} /></div>;
}

describe("GamePicture", () => {
  it("shows the placeholder when the picture fails before the mount effects have run", () => {
    render(<FailsAsItMounts src="/images/vehicles/Gone.png" />);
    expect(shown().getAttribute("src")).toBe(GAME_PICTURE_FALLBACK);
  });

  it("shows the placeholder after a later load error, and stops there", () => {
    render(<div data-testid="holder"><GamePicture src="/images/vehicles/Gone.png" /></div>);
    expect(shown().getAttribute("src")).toBe("/images/vehicles/Gone.png");
    fireEvent.error(shown());
    expect(shown().getAttribute("src")).toBe(GAME_PICTURE_FALLBACK);
    fireEvent.error(shown());
    expect(shown().getAttribute("src")).toBe(GAME_PICTURE_FALLBACK);
  });

  it("tries the new picture when the row shows another one", () => {
    const { rerender } = render(<div data-testid="holder"><GamePicture src="/images/vehicles/Gone.png" /></div>);
    fireEvent.error(shown());
    rerender(<div data-testid="holder"><GamePicture src="/images/vehicles/Sihaya.png" /></div>);
    expect(shown().getAttribute("src")).toBe("/images/vehicles/Sihaya.png");
  });

  it("retains an image error fired before passive effects", () => {
    function EarlyImageError() {
      const root = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        root.current!.querySelector("img")!.dispatchEvent(new Event("error"));
      }, []);
      return <div ref={root}><GamePicture src="/buggy.webp" /></div>;
    }

    const { container } = render(<EarlyImageError />);
    expect(container.querySelector("img")).toHaveAttribute("src", GAME_PICTURE_FALLBACK);
  });

  it("keeps a failed image on the placeholder and retries when the source changes", () => {
    const { container, rerender } = render(<GamePicture src="/buggy.webp" />);
    const image = () => container.querySelector("img")!;

    fireEvent.error(image());
    expect(image()).toHaveAttribute("src", GAME_PICTURE_FALLBACK);
    rerender(<GamePicture src="/buggy.webp" wide />);
    expect(image()).toHaveAttribute("src", GAME_PICTURE_FALLBACK);
    rerender(<GamePicture src="/bike.webp" />);
    expect(image()).toHaveAttribute("src", "/bike.webp");
    rerender(<GamePicture src="/buggy.webp" />);
    expect(image()).toHaveAttribute("src", "/buggy.webp");
  });
});
