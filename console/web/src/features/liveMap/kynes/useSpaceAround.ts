import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How much of the page's height is not the panel's own: what stands above it, and below it to the end of the page. The
 * style sheet takes it from the window's height, so that the page fits the window without a scroll bar. Measured, because
 * the page's head wraps with the width and the shell's layout is the admin's choice.
 */
export function useSpaceAround(panel: RefObject<HTMLElement | null>): number | null {
  const [around, setAround] = useState<number | null>(null);
  useLayoutEffect(() => {
    const own = panel.current;
    const page = own?.closest("main");
    if (!own || !page) return undefined;
    const measure = () => {
      const box = own.getBoundingClientRect();
      const end = Math.max(box.bottom, page.lastElementChild?.getBoundingClientRect().bottom ?? 0);
      setAround(Math.ceil(box.top + window.scrollY + end - box.bottom + (Number.parseFloat(getComputedStyle(page).paddingBottom) || 0)));
    };
    measure();
    window.addEventListener("resize", measure);
    // The page changes height when a banner comes or goes. The panel's own height does not change the result, so this ends.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(page);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
  }, [panel]);
  return around;
}
