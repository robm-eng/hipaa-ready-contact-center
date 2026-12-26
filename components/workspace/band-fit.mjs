"use client";
import { useEffect, useLayoutEffect } from "react";

// Facts drop in this order when the single-row call band runs out of room.
export const BAND_HIDE_ORDER = ["Previous calls", "Waited", "Direction", "Line"];
export const BAND_MIN_NAME = 220;

// Keep the caller name column at least 220px wide in the desktop band by
// hiding the lowest-priority facts first. Other band layouts stack on their
// own, so they always show every fact.
export function fitBandFacts(band) {
  if (!band) return;
  const factsEl = band.querySelector(".bar-facts");
  const items = factsEl ? [...factsEl.children] : [];
  for (const el of items) el.style.display = "";
  if (!factsEl || !items.length) return;
  if (band.clientWidth <= 1000) return;
  const style = getComputedStyle(band);
  if (!style.gridTemplateAreas.includes("who facts actions")) return;
  const px = (value) => parseFloat(value) || 0;
  const gap = px(style.columnGap);
  const contentWidth =
    band.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
  const stateWidth = band.querySelector(".bar-state")?.getBoundingClientRect().width ?? 0;
  const actionsWidth = band.querySelector(".bar-actions")?.getBoundingClientRect().width ?? 0;
  const budget = Math.max(
    0,
    contentWidth - stateWidth - actionsWidth - gap * 3 - BAND_MIN_NAME,
  );
  const widths = new Map(items.map((el) => [el, el.getBoundingClientRect().width]));
  let used = items.reduce((sum, el) => sum + widths.get(el), 0);
  for (const label of BAND_HIDE_ORDER) {
    if (used <= budget + 0.5) break;
    const el = items.find(
      (item) =>
        item.style.display !== "none" &&
        item.querySelector("dt")?.textContent?.trim() === label,
    );
    if (!el) continue;
    el.style.display = "none";
    used -= widths.get(el) ?? 0;
  }
}

export function useBandFit(ref) {
  useLayoutEffect(() => {
    fitBandFacts(ref.current);
  });
  useEffect(() => {
    const band = ref.current;
    if (!band) return undefined;
    const fit = () => fitBandFacts(band);
    const observer = new ResizeObserver(fit);
    observer.observe(band);
    const actions = band.querySelector(".bar-actions");
    if (actions) observer.observe(actions);
    const mutations = new MutationObserver(fit);
    mutations.observe(band, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    window.addEventListener("resize", fit);
    document.fonts?.ready?.then(fit).catch(() => {});
    return () => {
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [ref]);
}
