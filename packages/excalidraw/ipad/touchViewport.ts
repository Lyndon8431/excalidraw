import { MIN_ZOOM, MAX_ZOOM } from "@excalidraw/common";
import type {
  AppState,
  ExcalidrawImperativeAPI,
  NormalizedZoomValue,
} from "@excalidraw/excalidraw/types";

interface Point {
  x: number;
  y: number;
}

interface TouchSample extends Point {
  id: number;
  time: number;
  wide: boolean;
}

interface Contact {
  initial: Point;
  point: Point;
  startedAt: number;
  ignored: boolean;
  moved: boolean;
  tap?: () => void;
}

type Viewport = Pick<AppState, "scrollX" | "scrollY" | "zoom">;

type Gesture =
  | { kind: "pan"; contact: Contact; start: Point; viewport: Viewport }
  | {
      kind: "pinch";
      first: Contact;
      second: Contact;
      midpoint: Point;
      distance: number;
      viewport: Viewport;
    };

const dragThreshold = 8;
const pinchThreshold = 5;
const restingContactDelay = 500;

function distance(first: Point, second: Point) {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

export function createTouchViewport(
  ownerWindow: Window,
  getApi: () => ExcalidrawImperativeAPI | null,
  beforeNavigate: () => void,
  tapAt: (point: Point) => (() => void) | undefined,
  editingElement: () => boolean,
  setNavigating: (active: boolean) => void,
  translate: (next: Viewport) => void,
) {
  const contacts = new Map<number, Contact>();
  let gesture: Gesture | undefined;
  let lastViewport: Viewport | undefined;
  let frame: number | undefined;

  function cancelFrame() {
    if (frame === undefined) return;
    ownerWindow.cancelAnimationFrame(frame);
    frame = undefined;
  }

  function render() {
    const api = getApi();
    if (!api || !gesture) return;

    const { scrollX, scrollY, zoom } = gesture.viewport;
    let next: Viewport;
    if (gesture.kind === "pan") {
      const { point } = gesture.contact;
      if (distance(point, gesture.start) < dragThreshold && !lastViewport)
        return;
      next = {
        zoom,
        scrollX: scrollX + (point.x - gesture.start.x) / zoom.value,
        scrollY: scrollY + (point.y - gesture.start.y) / zoom.value,
      };
    } else {
      const spread = distance(gesture.first.point, gesture.second.point);
      if (Math.abs(spread - gesture.distance) < pinchThreshold && !lastViewport)
        return;
      const scale = Math.max(
        MIN_ZOOM,
        Math.min(MAX_ZOOM, (zoom.value * spread) / gesture.distance),
      );
      const { offsetLeft, offsetTop } = api.getAppState();
      // Anchor zoom to the initial midpoint. Moving both fingers together only
      // changes their position, so it does not translate the viewport.
      const ratio = 1 / scale - 1 / zoom.value;
      next = {
        zoom: { value: scale as NormalizedZoomValue },
        scrollX: scrollX + (gesture.midpoint.x - offsetLeft) * ratio,
        scrollY: scrollY + (gesture.midpoint.y - offsetTop) * ratio,
      };
    }

    const current = lastViewport ?? api.getAppState();
    if (
      current.zoom.value === next.zoom.value &&
      current.scrollX === next.scrollX &&
      current.scrollY === next.scrollY
    )
      return;
    lastViewport = next;
    setNavigating(true);
    beforeNavigate();
    translate(next);
  }

  function flushFrame() {
    if (frame === undefined) return;
    cancelFrame();
    render();
  }

  function rebase() {
    setNavigating(false);
    const active = [...contacts.values()].filter((contact) => !contact.ignored);
    const viewport = lastViewport ?? getApi()?.getAppState();
    lastViewport = undefined;
    gesture = undefined;
    if (!viewport) return;

    if (active.length === 1) {
      const contact = active[0];
      gesture = { kind: "pan", contact, start: contact.point, viewport };
    } else if (active.length === 2) {
      const [first, second] = active;
      const spread = distance(first.point, second.point);
      if (spread < 1) return;
      const midpoint = {
        x: (first.point.x + second.point.x) / 2,
        y: (first.point.y + second.point.y) / 2,
      };
      gesture = {
        kind: "pinch",
        first,
        second,
        distance: spread,
        midpoint,
        viewport,
      };
    }
  }

  return {
    hasTouches: () => contacts.size > 0,
    hasFinger: () => [...contacts.values()].some((contact) => !contact.ignored),
    start(sample: TouchSample, penDown: boolean) {
      const point = { x: sample.x, y: sample.y };
      const ignored = penDown || sample.wide;
      if (!ignored) {
        flushFrame();
        // A contact that was already resting before a new finger arrived
        // should not turn a single-finger drag into a pinch.
        for (const contact of contacts.values()) {
          if (
            !contact.moved &&
            sample.time - contact.startedAt >= restingContactDelay
          ) {
            contact.ignored = true;
          }
        }
      }
      const others = [...contacts.values()].filter(
        (contact) => !contact.ignored,
      );
      const tap = !ignored && !others.length ? tapAt(point) : undefined;
      if (!ignored) for (const contact of others) contact.tap = undefined;
      contacts.set(sample.id, {
        initial: point,
        point,
        startedAt: sample.time,
        ignored,
        moved: false,
        tap,
      });
      if (!ignored) rebase();
    },
    move(sample: TouchSample) {
      const contact = contacts.get(sample.id);
      if (!contact || contact.ignored) return;
      if (!contact.moved && sample.wide) {
        cancelFrame();
        contact.ignored = true;
        rebase();
        return;
      }
      contact.point = { x: sample.x, y: sample.y };
      contact.moved ||=
        distance(contact.initial, contact.point) >= dragThreshold;
      if (!gesture) rebase();
      if (gesture?.kind === "pan" && editingElement()) return;
      if (gesture && frame === undefined) {
        frame = ownerWindow.requestAnimationFrame(() => {
          frame = undefined;
          render();
        });
      }
    },
    end(sample: TouchSample, cancelled: boolean) {
      const id = sample.id;
      const contact = contacts.get(id);
      if (!contact) return;
      if (!contact.ignored) {
        if (!cancelled) flushFrame();
        else cancelFrame();
      }
      contacts.delete(id);
      if (
        !cancelled &&
        !contact.ignored &&
        !contact.moved &&
        !sample.wide &&
        sample.time - contact.startedAt <= 280 &&
        distance(contact.initial, sample) < dragThreshold
      ) {
        contact.tap?.();
      }
      if (!contact.ignored) rebase();
    },
    suspend() {
      setNavigating(false);
      cancelFrame();
      for (const contact of contacts.values()) contact.ignored = true;
      gesture = undefined;
      lastViewport = undefined;
    },
    reset() {
      setNavigating(false);
      cancelFrame();
      contacts.clear();
      gesture = undefined;
      lastViewport = undefined;
    },
  };
}
