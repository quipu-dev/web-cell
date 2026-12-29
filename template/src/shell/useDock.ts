import { useCallback, useEffect, useRef, useState } from "react";
import {
  BALL_SIZE,
  clamp,
  clampDock,
  defaultDock,
  snapDock,
  type DockEdge,
  type DockState,
  type Viewport
} from "./geometry.js";

const STORAGE_KEY = "cell.ball.v1";
const DRAG_THRESHOLD = 4;
const TOUCH_DRAG_THRESHOLD = 8;

/** The visible area, not the layout viewport: on phones the URL bar and the
 *  soft keyboard shrink visualViewport while innerHeight can lag behind. */
function viewport(): Viewport {
  if (typeof window === "undefined") return { width: 1200, height: 800 };
  const visual = window.visualViewport;
  return {
    width: Math.round(visual?.width ?? window.innerWidth),
    height: Math.round(visual?.height ?? window.innerHeight)
  };
}

function isEdge(value: unknown): value is DockEdge {
  return value === "top" || value === "bottom" || value === "left" || value === "right";
}

function load(): DockState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return defaultDock(viewport());
    const parsed = JSON.parse(raw) as Partial<DockState>;
    if (typeof parsed.x !== "number" || typeof parsed.y !== "number") return defaultDock(viewport());
    return clampDock({ edge: isEdge(parsed.edge) ? parsed.edge : "right", x: parsed.x, y: parsed.y }, viewport());
  } catch {
    return defaultDock(viewport());
  }
}

export type Dock = {
  state: DockState;
  dragging: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerCancel: () => void;
  /** Keyboard activation only; pointer activation is handled on pointerup. */
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
};

export function useDock(onToggle: () => void): Dock {
  const [state, setState] = useState<DockState>(load);
  const [dragging, setDragging] = useState(false);
  const start = useRef({ x: 0, y: 0, dx: 0, dy: 0 });
  const moved = useRef(false);
  const activePointer = useRef<number | undefined>(undefined);
  const threshold = useRef(DRAG_THRESHOLD);

  const save = useCallback((next: DockState): void => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Private mode: the position still works for this page.
    }
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      setState((current) => clampDock(current, viewport()));
    };
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
    };
  }, []);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (event.button !== 0) return;
      // A second finger during a drag must not restart it.
      if (activePointer.current !== undefined) return;
      activePointer.current = event.pointerId;
      threshold.current = event.pointerType === "touch" ? TOUCH_DRAG_THRESHOLD : DRAG_THRESHOLD;
      start.current = {
        x: event.clientX,
        y: event.clientY,
        dx: event.clientX - state.x,
        dy: event.clientY - state.y
      };
      moved.current = false;
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Older browsers may not support pointer capture; dragging still works.
      }
    },
    [state.x, state.y]
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (!dragging || event.pointerId !== activePointer.current) return;
      if (
        Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) >=
        threshold.current
      ) {
        moved.current = true;
      }
      if (!moved.current) return;
      const bounds = viewport();
      setState((current) => ({
        ...current,
        x: clamp(event.clientX - start.current.dx, 0, bounds.width - BALL_SIZE),
        y: clamp(event.clientY - start.current.dy, 0, bounds.height - BALL_SIZE)
      }));
    },
    [dragging]
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (!dragging || event.pointerId !== activePointer.current) return;
      activePointer.current = undefined;
      setDragging(false);
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      // Judge a tap by the release point too: if no move event arrived, a real
      // drag must still not toggle the panel (and hide the ball on phones).
      const travelled = Math.hypot(
        event.clientX - start.current.x,
        event.clientY - start.current.y
      );
      if (!moved.current && travelled < threshold.current) {
        onToggle();
        return;
      }
      setState((current) => {
        const next = snapDock({ x: event.clientX, y: event.clientY }, viewport());
        save(next);
        return next;
      });
    },
    [dragging, onToggle, save]
  );

  /** A cancelled touch keeps the ball where it is (clamped), never toggles. */
  const onPointerCancel = useCallback((): void => {
    if (!dragging || activePointer.current === undefined) return;
    activePointer.current = undefined;
    setDragging(false);
    setState((current) => {
      const next = clampDock(current, viewport());
      save(next);
      return next;
    });
  }, [dragging, save]);

  const onClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>): void => {
      // Browsers synthesize a click with detail 0 for keyboard and assistive
      // technology activation. Pointer clicks were already handled on pointerup.
      if (event.detail === 0) onToggle();
    },
    [onToggle]
  );

  return {
    state,
    dragging,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onClick
  };
}
