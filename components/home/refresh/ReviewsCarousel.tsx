"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import s from "./home.module.css";

/** One row of testimonials that scrolls sideways; swipe on touch, arrows on larger screens. */
export function ReviewsCarousel({ children, label }: { children: ReactNode; label: string }) {
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: false });

  const update = useCallback(() => {
    const el = track.current;
    if (!el) return;
    setEdges({ start: el.scrollLeft <= 4, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 4 });
  }, []);

  useEffect(() => {
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [update]);

  const move = (direction: 1 | -1) => {
    const el = track.current;
    const card = el?.firstElementChild as HTMLElement | null;
    if (!el || !card) return;
    el.scrollBy({ left: direction * (card.offsetWidth + 20), behavior: "smooth" });
  };

  return (
    <>
      <div className={s.reviewsNav}>
        <button type="button" className={s.reviewsArrow} onClick={() => move(-1)} disabled={edges.start} aria-label="Previous testimonial">
          <ChevronLeft aria-hidden="true" />
        </button>
        <button type="button" className={s.reviewsArrow} onClick={() => move(1)} disabled={edges.end} aria-label="Next testimonial">
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
      <div ref={track} className={s.reviewsTrack} onScroll={update} tabIndex={0} role="region" aria-label={label}>
        {children}
      </div>
    </>
  );
}
