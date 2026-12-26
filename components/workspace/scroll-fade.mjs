"use client";
import { useEffect } from "react";

const FADE = 24;

// Marks a horizontally scrolling strip with which edges have more content
// (so CSS can fade that edge) and keeps the current link fully clear of the
// fade. Used by the phone top bar and the Setup section list.
export function useScrollFade(ref, activeKey = "") {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 1) {
        delete el.dataset.scrollFade;
        return;
      }
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft < max - 1;
      el.dataset.scrollFade = left && right ? "both" : left ? "left" : "right";
    };
    const reveal = () => {
      if (el.scrollWidth - el.clientWidth <= 1) return;
      const current = el.querySelector('[aria-current="page"]');
      if (!current) return;
      const box = el.getBoundingClientRect();
      const link = current.getBoundingClientRect();
      if (link.left < box.left + FADE) {
        el.scrollLeft += link.left - box.left - FADE;
      } else if (link.right > box.right - FADE) {
        el.scrollLeft += link.right - box.right + FADE;
      }
    };
    const settle = () => {
      reveal();
      update();
    };
    settle();
    el.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", settle);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(settle)
        : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", settle);
      observer?.disconnect();
    };
  }, [ref, activeKey]);
}
