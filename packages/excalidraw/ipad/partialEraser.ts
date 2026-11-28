import { CaptureUpdateAction, newElementWith } from "@excalidraw/element";
import { randomId, viewportCoordsToSceneCoords } from "@excalidraw/common";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type {
  ExcalidrawElement,
  ExcalidrawFreeDrawElement,
} from "@excalidraw/excalidraw/element/types";

type XY = { x: number; y: number };
type Sample = XY & { pressure: number };
type Interval = [number, number];
const pixelRadius = 10;

// Clip a stroke segment against the capsule swept by the eraser between two events.
function erasedInterval(
  a: XY,
  b: XY,
  start: XY,
  end: XY,
  r: number,
): Interval | undefined {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const squared = dx * dx + dy * dy;
  const intervals: Interval[] = [];
  function include(lo: number, hi: number) {
    if (lo <= hi && hi >= 0 && lo <= 1)
      intervals.push([Math.max(0, lo), Math.min(1, hi)]);
  }
  for (const center of [start, end]) {
    const x = a.x - center.x,
      y = a.y - center.y;
    const dot = x * dx + y * dy;
    const c = x * x + y * y - r * r;
    if (!squared) {
      if (c <= 0) include(0, 1);
      continue;
    }
    const disc = dot * dot - squared * c;
    if (disc >= 0)
      include(
        (-dot - Math.sqrt(disc)) / squared,
        (-dot + Math.sqrt(disc)) / squared,
      );
  }
  const length = Math.hypot(end.x - start.x, end.y - start.y);
  if (length) {
    const ux = (end.x - start.x) / length,
      uy = (end.y - start.y) / length;
    const x = a.x - start.x,
      y = a.y - start.y;
    let lo = 0,
      hi = 1;
    for (const [pos, delta, min, max] of [
      [x * ux + y * uy, dx * ux + dy * uy, 0, length],
      [y * ux - x * uy, dy * ux - dx * uy, -r, r],
    ]) {
      if (!delta) {
        if (pos < min || pos > max) hi = -1;
        continue;
      }
      const s = (min - pos) / delta,
        t = (max - pos) / delta;
      lo = Math.max(lo, Math.min(s, t));
      hi = Math.min(hi, Math.max(s, t));
    }
    include(lo, hi);
  }
  if (intervals.length)
    return [
      Math.min(...intervals.map((i) => i[0])),
      Math.max(...intervals.map((i) => i[1])),
    ];
}

function bounds(points: XY[]) {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  for (const { x, y } of points) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  return { left, right, top, bottom };
}

function splitStroke(
  el: ExcalidrawFreeDrawElement,
  path: XY[],
  radius: number,
) {
  const local = el.points.map(([x, y], i) => ({
    x,
    y,
    pressure: el.pressures[i] ?? 0.5,
  }));
  if (!local.length) return [el];
  const box = bounds(local);
  const cx = (box.left + box.right) / 2,
    cy = (box.top + box.bottom) / 2;
  const cos = Math.cos(el.angle),
    sin = Math.sin(el.angle);
  const points = local.map(({ x, y, pressure }) => ({
    x: el.x + cx + (x - cx) * cos - (y - cy) * sin,
    y: el.y + cy + (x - cx) * sin + (y - cy) * cos,
    pressure,
  }));
  const r = radius + el.strokeWidth / 2;
  const strokeBox = bounds(points);
  const sweeps = path
    .map((end, i) => ({ start: path[Math.max(0, i - 1)], end }))
    .filter(
      ({ start, end }) =>
        Math.min(start.x, end.x) <= strokeBox.right + r &&
        Math.max(start.x, end.x) >= strokeBox.left - r &&
        Math.min(start.y, end.y) <= strokeBox.bottom + r &&
        Math.max(start.y, end.y) >= strokeBox.top - r,
    );
  if (!sweeps.length) return [el];
  let changed = false;
  const runs: Sample[][] = [];
  let run: Sample[] = [];
  function finish() {
    if (run.length) runs.push(run);
    run = [];
  }
  for (let i = 0; i < Math.max(points.length - 1, 1); i++) {
    const a = points[i],
      b = points[i + 1] ?? a;
    const cuts: Interval[] = [];
    const minX = Math.min(a.x, b.x) - r,
      maxX = Math.max(a.x, b.x) + r;
    const minY = Math.min(a.y, b.y) - r,
      maxY = Math.max(a.y, b.y) + r;
    for (const { start, end } of sweeps) {
      if (
        Math.max(start.x, end.x) < minX ||
        Math.min(start.x, end.x) > maxX ||
        Math.max(start.y, end.y) < minY ||
        Math.min(start.y, end.y) > maxY
      )
        continue;
      const cut = erasedInterval(a, b, start, end, r);
      if (cut) cuts.push(cut);
    }
    const at = (t: number) => ({
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      pressure: a.pressure + (b.pressure - a.pressure) * t,
    });
    let cursor = 0;
    for (const [lo, hi] of cuts.sort((p, q) => p[0] - q[0])) {
      if (hi <= cursor) continue;
      changed = true;
      if (lo > cursor) {
        if (!run.length) run.push(at(cursor));
        run.push(at(lo));
      }
      finish();
      cursor = Math.max(cursor, hi);
    }
    if (cursor < 1) {
      if (!run.length) run.push(at(cursor));
      run.push(b);
    }
  }
  if (!changed) return [el];
  finish();
  if (!runs.length) return [newElementWith(el, { isDeleted: true })];
  return runs.map((part, i) => {
    const first = part[0],
      b = bounds(part);
    return newElementWith(i ? { ...el, id: randomId(), index: null } : el, {
      x: first.x,
      y: first.y,
      width: b.right - b.left,
      height: b.bottom - b.top,
      angle: 0 as typeof el.angle,
      points: part.map(
        (p) =>
          [p.x - first.x, p.y - first.y] as unknown as typeof el.points[number],
      ),
      pressures: el.simulatePressure ? [] : part.map((p) => p.pressure),
    });
  });
}

export function createPartialEraser(
  host: HTMLElement,
  apiFor: () => ExcalidrawImperativeAPI | null,
) {
  let stroke:
    | {
        id: number;
        path: XY[];
        overlay: HTMLCanvasElement;
        target: HTMLElement;
      }
    | undefined;
  function cancel() {
    if (!stroke) return;
    const { id, target, overlay } = stroke;
    stroke = undefined;
    overlay.remove();
    if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
  }
  return {
    cancel,
    handle(event: PointerEvent, canvas: boolean) {
      const api = apiFor();
      if (!api || event.pointerType !== "pen") return false;
      const state = api.getAppState();
      if (
        event.type === "pointerdown" &&
        !stroke &&
        canvas &&
        event.button === 0 &&
        state.activeTool.type === "eraser" &&
        state.pencilPartialEraser
      ) {
        const overlay = host.ownerDocument.createElement("canvas");
        overlay.className = "erase-trail";
        overlay.width = host.clientWidth;
        overlay.height = host.clientHeight;
        host.append(overlay);
        const target = event.target as HTMLElement;
        target.setPointerCapture(event.pointerId);
        stroke = { id: event.pointerId, path: [], overlay, target };
      }
      if (!stroke || stroke.id !== event.pointerId) return false;
      if (event.type === "pointercancel") {
        cancel();
        return true;
      }
      const point = viewportCoordsToSceneCoords(event, state);
      const prev = stroke.path.at(-1);
      if (!prev || prev.x !== point.x || prev.y !== point.y) {
        stroke.path.push(point);
        const ctx = stroke.overlay.getContext("2d"),
          rect = host.getBoundingClientRect();
        if (ctx) {
          const x = event.clientX - rect.left,
            y = event.clientY - rect.top;
          ctx.beginPath();
          ctx.lineWidth = 2 * pixelRadius;
          ctx.lineCap = "round";
          ctx.strokeStyle = "#c8bddc";
          ctx.moveTo(
            x + ((prev?.x ?? point.x) - point.x) * state.zoom.value,
            y + ((prev?.y ?? point.y) - point.y) * state.zoom.value,
          );
          ctx.lineTo(x + 0.001, y);
          ctx.stroke();
        }
      }
      if (event.type === "pointerup") {
        const { path } = stroke;
        cancel();
        const before = api.getSceneElementsIncludingDeleted();
        const after = before.flatMap<ExcalidrawElement>((el) =>
          el.type === "freedraw" && !el.isDeleted && !el.locked
            ? splitStroke(el, path, pixelRadius / state.zoom.value)
            : [el],
        );
        if (
          after.length !== before.length ||
          after.some((el, i) => el !== before[i])
        )
          api.updateScene({
            elements: after,
            captureUpdate: CaptureUpdateAction.IMMEDIATELY,
          });
      }
      return true;
    },
  };
}
