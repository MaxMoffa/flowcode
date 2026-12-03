import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./size-reveal.css";

/** Duration of the outer element's first transition, in ms (0 when none, e.g. reduced motion). */
function transitionMs(el: HTMLElement): number {
  const first = getComputedStyle(el).transitionDuration.split(",")[0]?.trim() ?? "0s";
  const value = parseFloat(first) || 0;
  return first.endsWith("ms") ? value : value * 1000;
}

/**
 * Opens and closes its content along one axis with an explicit px size set from
 * JS (current size -> measured size), so interruptions start where the box is
 * and content changes while open follow smoothly. No grid 0fr trick. Closing
 * keeps the last content (inert) until the transition ends.
 */
export function SizeReveal({
  show,
  children,
  className,
  axis = "height",
  appear = false,
}: {
  show: boolean;
  children: ReactNode;
  className?: string;
  axis?: "height" | "width";
  /** Animate in when mounted already shown. */
  appear?: boolean;
}) {
  const [mounted, setMounted] = useState(show);
  const [shown, setShown] = useState(show && !appear);
  const last = useRef<ReactNode>(children);
  if (show) last.current = children;
  if (show && !mounted) setMounted(true);
  const instant = useRef(show && !appear);
  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const measure = () => (axis === "height" ? inner.scrollHeight : inner.scrollWidth);
    const current = () => outer.getBoundingClientRect()[axis];
    if (show) {
      const from = current();
      if (instant.current) {
        instant.current = false;
        outer.style[axis] = `${measure()}px`;
        setShown(true);
      } else {
        outer.style[axis] = `${from}px`;
        void outer.offsetHeight;
        outer.style[axis] = `${measure()}px`;
        setShown(true);
      }
      const observer = new ResizeObserver(() => {
        const to = `${measure()}px`;
        if (outer.style[axis] !== to) outer.style[axis] = to;
      });
      observer.observe(inner);
      return () => observer.disconnect();
    }
    const from = current();
    outer.style[axis] = `${from}px`;
    void outer.offsetHeight;
    outer.style[axis] = "0px";
    setShown(false);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setMounted(false);
    };
    const onEnd = (e: TransitionEvent) => {
      if (e.target === outer && e.propertyName === axis) finish();
    };
    outer.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(finish, transitionMs(outer) + 50);
    return () => {
      outer.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [show, axis]);

  if (!show && !mounted) return null;
  return (
    <div ref={outerRef} className={`size-reveal is-${axis}${className ? ` ${className}` : ""}`} data-state={show ? (shown ? "open" : "enter") : "closing"} inert={!show}>
      <div ref={innerRef} className="size-reveal-inner">
        {show ? children : last.current}
      </div>
    </div>
  );
}
