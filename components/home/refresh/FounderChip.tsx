"use client";

import Image from "next/image";
import { Plus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import s from "./home.module.css";

/**
 * The founder badge on the hero photo (desktop). Closed, it is just the avatar with a small "+"
 * hint; a click or tap slides it open to show who she is and a link to her section below.
 * Disclosure pattern: the avatar is a real button with aria-expanded, and the details sit next to it
 * (not inside it) so the button's name stays short. Escape or a click elsewhere closes it.
 */
export function FounderChip({ src }: { src: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    const onPointer = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  return (
    <div ref={root} className={s.heroChip} data-open={open ? "" : undefined}>
      <button
        ref={button}
        type="button"
        className={s.chipToggle}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        <Image src={src} width={52} height={52} sizes="52px" alt="" />
        <span className="sr-only">About the founder</span>
        <span className={s.chipBadge} aria-hidden="true">
          <Plus strokeWidth={3} />
        </span>
      </button>
      <div id={panelId} className={s.chipPanel}>
        <div className={s.chipClip}>
          <div className={s.chipText}>
            <strong>Ceenami, founder</strong>
            <span>Vacation rental owner in Volusia County</span>
            <a href="#home-founder-h" onClick={() => setOpen(false)}>
              Meet Ceenami
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
