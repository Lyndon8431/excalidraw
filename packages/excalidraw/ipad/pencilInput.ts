import type App from "../components/App";
import { CaptureUpdateAction, getCommonBounds } from "@excalidraw/element";
import {
  sceneCoordsToViewportCoords,
  viewportCoordsToSceneCoords,
} from "@excalidraw/common";
import { t } from "../i18n";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { createPartialEraser } from "./partialEraser";
import { flushSync } from "react-dom";
import { createTouchViewport } from "./touchViewport";

const pointerEvents = [
  "pointerdown",
  "pointermove",
  "pointerup",
  "pointercancel",
] as const;
const touchEvents = [
  "touchstart",
  "touchmove",
  "touchend",
  "touchcancel",
] as const;
const gestureEvents = ["gesturestart", "gesturechange", "gestureend"] as const;
const textSelector = "textarea.excalidraw-wysiwyg";
const tapRadius = 9;
const tapDuration = 250;
const doubleTapDelay = 330;

type WebKitTouch = Touch & { touchType?: string };

interface TextPress {
  input: HTMLTextAreaElement | null;
  canvas: HTMLCanvasElement;
  x: number;
  y: number;
  startedAt: number;
  canOpen: boolean;
}

function elementAtPoint(
  api: ExcalidrawImperativeAPI,
  point: { x: number; y: number },
  textOnly = false,
) {
  const elements = api.getSceneElements();
  const zoom = api.getAppState().zoom.value;
  for (let index = elements.length - 1; index >= 0; index--) {
    const element = elements[index];
    const tolerance = (element.type === "arrow" ? 18 : 5) / zoom;
    if (
      (textOnly && element.type !== "text") ||
      element.locked ||
      !element.opacity
    )
      continue;
    const container =
      element.type === "text" &&
      element.containerId &&
      elements.find((item) => item.id === element.containerId);
    if (container && container.locked) continue;
    const angle = container
      ? container.type === "arrow"
        ? 0
        : container.angle
      : element.angle;
    const line =
      element.type === "freedraw" ||
      element.type === "arrow" ||
      element.type === "line";
    let cx = element.x + element.width / 2;
    let cy = element.y + element.height / 2;
    if (line) {
      const [left, top, right, bottom] = getCommonBounds([element]);
      if (
        point.x < left - tolerance ||
        point.x > right + tolerance ||
        point.y < top - tolerance ||
        point.y > bottom + tolerance
      )
        continue;
      cx = (left + right) / 2;
      cy = (top + bottom) / 2;
    }
    const dx = point.x - cx,
      dy = point.y - cy;
    const x = dx * Math.cos(angle) + dy * Math.sin(angle);
    const y = dy * Math.cos(angle) - dx * Math.sin(angle);
    if (line) {
      const px = x + cx - element.x,
        py = y + cy - element.y;
      const radius = tolerance + element.strokeWidth / 2;
      for (let i = 0; i < element.points.length; i++) {
        const [ax, ay] = element.points[Math.max(0, i - 1)];
        const [bx, by] = element.points[i];
        const vx = bx - ax,
          vy = by - ay;
        const t = Math.max(
          0,
          Math.min(
            1,
            ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy || 1),
          ),
        );
        if (Math.hypot(px - ax - t * vx, py - ay - t * vy) <= radius)
          return element;
      }
      continue;
    }
    const nx = Math.abs(x) / (element.width / 2 || 1);
    const ny = Math.abs(y) / (element.height / 2 || 1);
    if (nx > 1 || ny > 1) continue;
    if (element.type === "ellipse" && nx * nx + ny * ny > 1) continue;
    if (element.type === "diamond" && nx + ny > 1) continue;
    return element;
  }
}

export function attachPencilInput(host: HTMLElement, app: App) {
  const getApi = () => app.api;
  const view = host.ownerDocument.defaultView;
  if (!view) return;
  const ownerWindow = view;
  const {
    performance,
    HTMLCanvasElement,
    HTMLTextAreaElement,
    MutationObserver,
  } = ownerWindow;

  const eraser = createPartialEraser(host, getApi);
  let pencilPointer: { id: number } | undefined;
  let penReleaseFrame: number | undefined;
  let textPress: TextPress | undefined;
  let inkStart: PointerEvent | undefined;
  let inkHoldTimer: number | undefined;
  let replayedInkStart: PointerEvent | undefined;
  let firstTap: { press: TextPress; at: number } | undefined;
  let pendingTap: number | undefined;
  let lastTextPenUp: { x: number; y: number; at: number } | undefined;
  let preview:
    | {
        input: HTMLTextAreaElement;
        box: HTMLDivElement;
        observer: MutationObserver;
        restoreAttributes: () => void;
      }
    | undefined;
  let appendOnInput = false;
  let composing = false;
  let mutedInput: HTMLTextAreaElement | undefined;
  function muteFingerKeyboard() {
    if (!preview || mutedInput || pencilPointer || nativeStylus.size) return;
    mutedInput = preview.input;
    mutedInput.inputMode = "none";
    // Direct skin contact can land on the full-canvas textarea before there
    // is any pen signal or large contact radius to classify it as a palm.
    // Keep the focused node, its selection and any active IME composition.
    if (!composing) mutedInput.readOnly = true;
  }
  function restoreFingerKeyboard() {
    if (mutedInput) {
      mutedInput.readOnly = false;
      mutedInput.removeAttribute("inputmode");
    }
    mutedInput = undefined;
  }
  const ignoredTouches = new Set<number>();
  const nativeTouches = new Set<number>();
  const nativeStylus = new Set<number>();
  const touchViewport = createTouchViewport(
    ownerWindow,
    getApi,
    markWriting,
    fingerTap,
    () => !!fingerEdit,
    (active) => host.toggleAttribute("data-navigating", active),
    (next) => app.viewport.translate(next),
  );
  let safariGestureSuppressed = false;
  let multiTouch = false;
  let lastTouchMenuGuardEnd = -Infinity;

  function trackMultiTouch() {
    const count = Math.max(nativeTouches.size, ignoredTouches.size);
    const active = multiTouch ? count > 0 : count > 1;
    if (active && !multiTouch) {
      // A forwarded touch-down starts Excalidraw's long-press timer. Its
      // pointer-cancel handler clears that timer when navigation takes over.
      const canvas = host.querySelector("canvas.interactive");
      if (canvas) {
        const cancel = new ownerWindow.PointerEvent("pointercancel", {
          bubbles: true,
          pointerType: "touch",
          pointerId: ignoredTouches.values().next().value ?? 0,
        });
        forwarded = cancel;
        try {
          canvas.dispatchEvent(cancel);
        } finally {
          forwarded = undefined;
        }
      }
      const api = getApi();
      if (api?.getAppState().contextMenu)
        api.updateScene({ appState: { contextMenu: null } });
    }
    if (multiTouch && !active) lastTouchMenuGuardEnd = performance.now();
    multiTouch = active;
  }

  // Place a non-editable hit target on the palm side *before* skin lands.
  // Using scene coordinates keeps the anchor with the writing during navigation.
  let shield: HTMLDivElement | undefined;
  let anchor: { x: number; y: number } | undefined;
  function rememberTip(x: number, y: number) {
    const api = getApi();
    if (!api || !preview) return;
    anchor = viewportCoordsToSceneCoords(
      { clientX: x, clientY: y },
      api.getAppState(),
    );
    positionShield();
  }
  function positionShield() {
    const api = getApi();
    if (!shield || !api || !anchor || !preview) return;
    const direction = getApi()?.getAppState().pencilPalmDirection ?? -1;
    shield.hidden = !(direction >= 0 && direction < 8);
    if (shield.hidden) return;
    const angle = (direction * Math.PI) / 4;
    const scale =
      [0.75, 1, 1.35][getApi()?.getAppState().pencilPalmSize ?? 1] ?? 1;
    const length = 180 * scale,
      width = 138 * scale;
    const tip = sceneCoordsToViewportCoords(
      { sceneX: anchor.x, sceneY: anchor.y },
      api.getAppState(),
    );
    const area = preview.input.getBoundingClientRect();
    const offset = length / 2 + 16;
    Object.assign(shield.style, {
      left: tip.x - area.left + offset * Math.cos(angle) - length / 2 + "px",
      top: tip.y - area.top + offset * Math.sin(angle) - width / 2 + "px",
      width: length + "px",
      height: width + "px",
      transform: "rotate(" + angle + "rad)",
    });
  }

  function isCanvas(target: EventTarget | null): target is HTMLCanvasElement {
    return (
      target instanceof HTMLCanvasElement &&
      target.matches("canvas.interactive") &&
      host.contains(target)
    );
  }

  function isTextInput(
    target: EventTarget | null,
  ): target is HTMLTextAreaElement {
    return (
      target instanceof HTMLTextAreaElement &&
      target.matches(textSelector) &&
      host.contains(target)
    );
  }

  function drawingSurface(target: EventTarget | null) {
    return isCanvas(target) || isTextInput(target) || target === shield;
  }

  function canvasFor(target: EventTarget | null) {
    if (isCanvas(target)) return target;
    return isTextInput(target) || target === shield
      ? host.querySelector<HTMLCanvasElement>("canvas.interactive")
      : null;
  }

  function stop(event: Event) {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }

  function cancelPendingTap() {
    firstTap = undefined;
    ownerWindow.clearTimeout(pendingTap);
    pendingTap = undefined;
  }

  function markWriting() {
    cancelPendingTap();
    if (textPress) textPress.canOpen = false;
  }

  let editingExistingText = false;

  function openTextBox(press: TextPress) {
    const api = getApi();
    const tool = api?.getAppState().activeTool;
    if (
      !api ||
      !press.canvas.isConnected ||
      host.querySelector(textSelector) !== press.input ||
      !tool ||
      !["text", "selection", "freedraw"].includes(tool.type)
    )
      return;

    const state = api.getAppState();
    const point = viewportCoordsToSceneCoords(
      { clientX: press.x, clientY: press.y },
      state,
    );
    const existing = elementAtPoint(api, point, true);
    if (!press.input && tool.type !== "text" && !existing) return;
    if (press.input) return;

    editingExistingText = !!existing;
    if (tool.type === "freedraw")
      api.setActiveTool({ type: "text", locked: tool.locked });
    const textElement = existing?.type === "text" ? existing : null;
    app.text.startTextEditing({
      sceneX: point.x,
      sceneY: point.y,
      textElement,
      insertAtParentCenter: false,
      initialSelection: textElement
        ? { start: textElement.text.length, end: textElement.text.length }
        : undefined,
    });
  }

  function beginTextPress(x: number, y: number, canvas: HTMLCanvasElement) {
    if (textPress) return;
    if (pendingTap !== undefined) cancelPendingTap();
    const input = host.querySelector<HTMLTextAreaElement>(textSelector);
    if (!input) {
      const api = getApi();
      if (!api) return;
      const state = api.getAppState();
      if (state.activeTool.type !== "text") {
        const point = viewportCoordsToSceneCoords(
          { clientX: x, clientY: y },
          state,
        );
        if (
          state.activeTool.type !== "freedraw" ||
          !elementAtPoint(api, point, true)
        ) {
          cancelPendingTap();
          return;
        }
      }
    }
    if (input && preview?.input === input) {
      const rect = preview.box.getBoundingClientRect();
      appendOnInput =
        x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
    }
    textPress = {
      input,
      canvas,
      x,
      y,
      startedAt: performance.now(),
      canOpen: true,
    };
  }

  function queueTextBox(press: TextPress) {
    cancelPendingTap();
    // Finish dispatching the lift before replacing its target textarea.
    pendingTap = ownerWindow.setTimeout(() => {
      pendingTap = undefined;
      openTextBox(press);
    }, 0);
  }

  function handleTextPress(
    x: number,
    y: number,
    ended: boolean,
    cancelled: boolean,
  ) {
    const press = textPress;
    if (!press) return;
    if (!cancelled && Math.hypot(x - press.x, y - press.y) > tapRadius)
      markWriting();
    if (!ended) return;

    textPress = undefined;
    const now = performance.now();
    lastTextPenUp = { x, y, at: now };
    if (cancelled) {
      cancelPendingTap();
      return;
    }
    if (!press.canOpen || now - press.startedAt > tapDuration) {
      markWriting();
      return;
    }

    if (press.input) return;
    if (getApi()?.getAppState().activeTool.type === "text") {
      queueTextBox(press);
      return;
    }

    const previous = firstTap;
    if (
      previous &&
      now - previous.at <= doubleTapDelay &&
      previous.press.input === press.input &&
      previous.press.canvas === press.canvas
    ) {
      queueTextBox(press);
    } else {
      cancelPendingTap();
      firstTap = { press, at: now };
    }
  }

  function clearInkStart() {
    ownerWindow.clearTimeout(inkHoldTimer);
    inkStart = undefined;
  }

  function resumeInkStroke() {
    const down = inkStart;
    clearInkStart();
    if (
      !down ||
      !isCanvas(down.target) ||
      getApi()?.getAppState().activeTool.type !== "freedraw"
    )
      return;
    textPress = undefined;
    cancelPendingTap();
    // Only a quick, stationary tap on existing text is reserved for reopening.
    // Pass dragging or holding the tip over a word back to the drawing tool.
    replayedInkStart = new ownerWindow.PointerEvent("pointerdown", down);
    try {
      down.target.dispatchEvent(replayedInkStart);
    } finally {
      replayedInkStart = undefined;
    }
  }

  // Let the editor resolve its own handles, linear points and group selection.
  // The touch pointer is still active, so native pointer capture uses its real ID.
  let fingerEdit:
    | {
        canvas: HTMLCanvasElement;
        id: number;
        touchId?: number;
        x: number;
        y: number;
      }
    | undefined;

  let forwarded: PointerEvent | undefined;
  const cancelLongPress = new ownerWindow.Event("touchmove", { bubbles: true });
  function forwardEdit(type: string, x: number, y: number) {
    const edit = fingerEdit;
    if (!edit) return;
    edit.x = x;
    edit.y = y;
    forwarded = new ownerWindow.PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerType: "touch",
      pointerId: edit.id,
      isPrimary: true,
      clientX: x,
      clientY: y,
      button: type === "pointermove" ? -1 : 0,
      buttons: type === "pointerup" ? 0 : 1,
    });
    try {
      edit.canvas.dispatchEvent(forwarded);
    } finally {
      forwarded = undefined;
    }
    if (type === "pointerdown") {
      // The selection tool needs a touch pointer for finger-sized handles.
      // Its canvas touchmove handler invalidates its pending long-press timer
      // without ending the pointer stream or moving the element.
      edit.canvas.dispatchEvent(cancelLongPress);
    } else if (type === "pointerup") {
      lastTouchMenuGuardEnd = performance.now();
      fingerEdit = undefined;
    }
  }

  function finishEdit() {
    if (fingerEdit) forwardEdit("pointerup", fingerEdit.x, fingerEdit.y);
  }

  function startEdit(
    event: { clientX: number; clientY: number; pointerId: number },
    canvas: HTMLCanvasElement,
  ) {
    const api = getApi();
    if (!api || preview) return;
    const state = api.getAppState();
    const selected = state.selectedElementIds;
    const point = viewportCoordsToSceneCoords(event, state);
    const nearby = (
      elements: ReturnType<typeof api.getSceneElements>,
      padding: number,
    ) => {
      if (!elements.length) return false;
      const [left, top, right, bottom] = getCommonBounds(elements);
      const pad = padding / state.zoom.value;
      return (
        point.x >= left - pad &&
        point.x <= right + pad &&
        point.y >= top - pad &&
        point.y <= bottom + pad
      );
    };
    const elements = api.getSceneElements();
    const selectionNearby =
      state.activeTool.type === "selection" &&
      nearby(
        elements.filter((element) => selected[element.id]),
        48,
      );
    const arrowNearby = elements.some(
      (e) => e.type === "arrow" && !e.locked && nearby([e], 20),
    );
    const touched = elementAtPoint(api, point);
    if (!selectionNearby && !arrowNearby && !touched) return;

    const tool = state.activeTool;
    const selection = {
      selectedElementIds: selected,
      selectedGroupIds: state.selectedGroupIds,
      editingGroupId: state.editingGroupId,
    };
    if (tool.type !== "selection")
      flushSync(() => api.setActiveTool({ type: "selection" }));
    // Hollow shapes count as finger targets even when a mouse would hit their interior.
    if (touched && !selectionNearby && !selected[touched.id]) {
      flushSync(() =>
        api.selection.select([touched.id], {
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );
    }
    let hit = false;
    const unsubscribe = api.onPointerDown((_tool, down) => {
      hit = !!(
        down.resize.handleType ||
        down.hit.element ||
        down.hit.hasHitCommonBoundingBoxOfSelectedElements
      );
    });
    fingerEdit = {
      canvas,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    try {
      flushSync(() => forwardEdit("pointerdown", event.clientX, event.clientY));
    } finally {
      unsubscribe();
    }
    if (!hit) {
      flushSync(finishEdit);
      flushSync(() => {
        // Restore the previous tool without api.setActiveTool for the image tool:
        // that call makes Excalidraw open its own (invisible on iPad) file picker,
        // whose cancel handler later switches the tool to selection (tool 1).
        if (tool.type === "image")
          api.updateScene({
            appState: { activeTool: tool },
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        else if (tool.type !== "selection") api.setActiveTool(tool);
        api.updateScene({
          appState: selection,
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      });
    }
  }

  function onPointer(event: PointerEvent) {
    if (event.type === "pointerdown" && !drawingSurface(event.target)) return;
    if (event === replayedInkStart || event === forwarded) return;
    if (
      event.type === "pointerdown" &&
      event.pointerType === "mouse" &&
      (event.button === 2 || event.ctrlKey)
    )
      lastTouchMenuGuardEnd = -Infinity;
    const canvasTarget = isCanvas(event.target);
    const ended = event.type === "pointerup" || event.type === "pointercancel";
    if (eraser.handle(event, canvasTarget)) {
      if (event.pointerType === "pen") {
        pencilPointer = ended ? undefined : { id: event.pointerId };
        if (event.type === "pointerdown") touchViewport.suspend();
      }
      stop(event);
      return;
    }
    if (event.pointerType === "pen") {
      if (drawingSurface(event.target) && event.type !== "pointercancel")
        rememberTip(event.clientX, event.clientY);
      if (event.type === "pointerdown") {
        // A fresh down in the same stream supersedes a release swallowed by Scribble.
        if (pencilPointer && !nativeStylus.size) {
          clearInkStart();
          textPress = undefined;
        }

        const canvas = canvasFor(event.target);
        if (canvas && event.button === 0) {
          beginTextPress(event.clientX, event.clientY, canvas);
          if (
            textPress &&
            !textPress.input &&
            getApi()?.getAppState().activeTool.type === "freedraw"
          ) {
            inkStart = event;
            inkHoldTimer = ownerWindow.setTimeout(resumeInkStroke, tapDuration);
          }
        } else {
          markWriting();
        }

        if (
          canvasTarget ||
          isTextInput(event.target) ||
          event.target === shield
        ) {
          finishEdit();
          pencilPointer = { id: event.pointerId };
          restoreFingerKeyboard();
          touchViewport.suspend();
        }
      }
      if (event.pointerId === pencilPointer?.id) {
        if (
          inkStart &&
          event.type === "pointermove" &&
          Math.hypot(
            event.clientX - inkStart.clientX,
            event.clientY - inkStart.clientY,
          ) > tapRadius
        ) {
          resumeInkStroke();
        }
        if (ended) clearInkStart();
        if (textPress) {
          // Preserve native Scribble default actions. The editor's window
          // handlers would otherwise interpret the press as a request to submit.
          event.stopImmediatePropagation();
          // Scribble can take over the pointer stream while the same native
          // stylus touch continues. Its touchend still carries the actual lift.
          if (event.type !== "pointercancel" || !nativeStylus.size) {
            handleTextPress(
              event.clientX,
              event.clientY,
              ended,
              event.type === "pointercancel",
            );
          }
        }
        if (ended) pencilPointer = undefined;
      }
      return;
    }
    if (event.pointerType !== "touch") return;

    // Excalidraw also listens for pointer move/up on the window while drawing.
    // Block the entire contact so lifting a palm cannot finish a pencil stroke.
    const penDown = pencilPointer !== undefined || nativeStylus.size > 0;
    const guardedCanvas = drawingSurface(event.target);
    if (event.type === "pointerdown" && guardedCanvas) {
      const sample = pointerSample(event);
      if (
        event.isTrusted &&
        !nativeTouches.size &&
        !penDown &&
        !sample.wide &&
        isCanvas(event.target)
      ) {
        if (fingerEdit && fingerEdit.id !== event.pointerId) finishEdit();
        else if (!touchViewport.hasFinger()) startEdit(event, event.target);
      }
      ignoredTouches.add(event.pointerId);
      trackMultiTouch();
      if (guardedCanvas && event.target !== shield) muteFingerKeyboard();
      if (guardedCanvas && nativeTouches.size === 0)
        touchViewport.start(pointerSample(event), penDown);
    }
    if (ignoredTouches.has(event.pointerId) || guardedCanvas) {
      stop(event);
      if (
        fingerEdit?.id === event.pointerId &&
        fingerEdit.touchId === undefined &&
        event.type === "pointermove"
      ) {
        forwardEdit("pointermove", event.clientX, event.clientY);
      }
      if (ended) {
        if (
          fingerEdit?.id === event.pointerId &&
          fingerEdit.touchId === undefined
        )
          finishEdit();
        ignoredTouches.delete(event.pointerId);
        trackMultiTouch();
        if (!nativeTouches.size)
          touchViewport.end(
            pointerSample(event),
            event.type === "pointercancel",
          );
        if (!nativeTouches.size && !ignoredTouches.size)
          restoreFingerKeyboard();
      } else if (
        event.type === "pointermove" &&
        !penDown &&
        !nativeTouches.size
      ) {
        touchViewport.move(pointerSample(event));
      }
    }
  }

  function pointerSample(event: PointerEvent) {
    const palmWidth = 72;
    return {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      wide:
        event.target === shield ||
        event.width > palmWidth ||
        event.height > palmWidth,
    };
  }

  function onTouch(event: TouchEvent) {
    if (event === cancelLongPress || !("changedTouches" in event)) return;
    const changes = Array.from(event.changedTouches) as WebKitTouch[];
    const ended = event.type === "touchend" || event.type === "touchcancel";
    let guarded = false;
    let isStylus = false;

    // Safari can report a native stylus sequence without matching pointer
    // events. Both streams share one press and only its first end counts.
    for (const touch of changes) {
      if (touch.touchType !== "stylus" || !drawingSurface(touch.target))
        continue;
      isStylus = true;
      if (event.type !== "touchcancel")
        rememberTip(touch.clientX, touch.clientY);
      if (event.type === "touchstart") {
        const canvas = canvasFor(touch.target);
        if (canvas) beginTextPress(touch.clientX, touch.clientY, canvas);
        nativeStylus.add(touch.identifier);
        restoreFingerKeyboard();
        touchViewport.suspend();
      }
      if (nativeStylus.has(touch.identifier)) {
        if (event.type !== "touchcancel" || !pencilPointer) {
          handleTextPress(
            touch.clientX,
            touch.clientY,
            ended,
            event.type === "touchcancel",
          );
        }
        if (ended) {
          clearInkStart();
          nativeStylus.delete(touch.identifier);
        }
      }
    }

    if (ended && isStylus && nativeStylus.size === 0 && pencilPointer) {
      // Some Scribble sequences finish as TouchEvents without a matching
      // pointerup. Give the pointer event this frame before clearing it.
      const endingPointer = pencilPointer;
      if (penReleaseFrame !== undefined)
        ownerWindow.cancelAnimationFrame(penReleaseFrame);
      penReleaseFrame = ownerWindow.requestAnimationFrame(() => {
        penReleaseFrame = undefined;
        if (pencilPointer === endingPointer && nativeStylus.size === 0) {
          pencilPointer = undefined;
          if (textPress) markWriting();
          textPress = undefined;
        }
      });
    }

    const penDown = pencilPointer !== undefined || nativeStylus.size > 0;
    for (const touch of changes) {
      if (touch.touchType === "stylus") continue;
      const { identifier: id } = touch;
      const sample = {
        id,
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
        wide:
          touch.target === shield || touch.radiusX > 36 || touch.radiusY > 36,
      };
      if (event.type === "touchstart" && drawingSurface(touch.target)) {
        // Drop provisional pointer samples when the native touch stream
        // arrives. Either stream alone can drive a one-finger pan.
        if (!nativeTouches.size) touchViewport.reset();
        if (
          !fingerEdit &&
          !nativeTouches.size &&
          !penDown &&
          !sample.wide &&
          event.isTrusted &&
          isCanvas(touch.target)
        ) {
          startEdit(
            { clientX: touch.clientX, clientY: touch.clientY, pointerId: id },
            touch.target,
          );
        }
        if (fingerEdit && !sample.wide) {
          if (fingerEdit.touchId === undefined) fingerEdit.touchId = id;
          else if (fingerEdit.touchId !== id) finishEdit();
        }
        if (touch.target !== shield) muteFingerKeyboard();
        nativeTouches.add(id);
        trackMultiTouch();
        touchViewport.start(sample, penDown);
      }
      if (!nativeTouches.has(id)) continue;
      guarded = true;
      if (!isStylus && event.cancelable) event.preventDefault();
      if (fingerEdit?.touchId === id) {
        if (ended) finishEdit();
        else if (event.type === "touchmove")
          forwardEdit("pointermove", sample.x, sample.y);
      }
      if (ended) {
        nativeTouches.delete(id);
        trackMultiTouch();
        touchViewport.end(sample, event.type === "touchcancel");
        if (!nativeTouches.size && !ignoredTouches.size)
          restoreFingerKeyboard();
      } else if (event.type === "touchmove" && !penDown) {
        touchViewport.move(sample);
      }
    }

    if (isStylus && host.querySelector(textSelector)) {
      // Let WebKit deliver the stylus contact to the full-size native field.
      if (isCanvas(event.target)) event.stopImmediatePropagation();
    } else if (guarded || isCanvas(event.target)) {
      stop(event);
    }
  }

  function onSafariGesture(event: Event) {
    // Safari also delivers a separate gesture event that Excalidraw would
    // handle as trackpad zoom. Keep one viewport update path for screen touches.
    if (event.type === "gesturestart") {
      safariGestureSuppressed =
        touchViewport.hasTouches() ||
        pencilPointer !== undefined ||
        nativeStylus.size > 0;
    }
    if (
      safariGestureSuppressed ||
      touchViewport.hasTouches() ||
      pencilPointer !== undefined ||
      nativeStylus.size > 0
    ) {
      stop(event);
    }
    if (event.type === "gestureend") safariGestureSuppressed = false;
  }

  function onShieldApproach(event: PointerEvent) {
    if (event.pointerType === "pen" && event.target === shield)
      rememberTip(event.clientX, event.clientY);
  }

  function onCanvasContextMenu(event: Event) {
    if (
      event.target === shield ||
      (drawingSurface(event.target) &&
        (fingerEdit ||
          multiTouch ||
          performance.now() - lastTouchMenuGuardEnd < 750))
    )
      stop(event);
  }

  function onShieldDefault(event: Event) {
    if (event.target === shield) stop(event);
  }

  function onCompatibilityClick(event: MouseEvent) {
    if (event.target === shield) {
      stop(event);
      return;
    }
    if (!event.isTrusted || !drawingSurface(event.target)) return;
    const previousUp = lastTextPenUp;
    const fromPen =
      previousUp &&
      performance.now() - previousUp.at < 160 &&
      Math.hypot(event.clientX - previousUp.x, event.clientY - previousUp.y) <=
        tapRadius;
    if (textPress || fromPen) stop(event);
  }

  function resetPointers() {
    eraser.cancel();
    finishEdit();
    if (penReleaseFrame !== undefined)
      ownerWindow.cancelAnimationFrame(penReleaseFrame);
    penReleaseFrame = undefined;
    clearInkStart();
    pencilPointer = undefined;
    textPress = undefined;
    lastTextPenUp = undefined;
    cancelPendingTap();
    restoreFingerKeyboard();
    ignoredTouches.clear();
    nativeTouches.clear();
    multiTouch = false;
    lastTouchMenuGuardEnd = -Infinity;
    nativeStylus.clear();
    touchViewport.reset();
    safariGestureSuppressed = false;
  }

  const capture = { capture: true, passive: false };
  for (const type of pointerEvents)
    ownerWindow.addEventListener(type, onPointer, capture);
  for (const type of touchEvents)
    ownerWindow.addEventListener(type, onTouch, capture);
  for (const type of gestureEvents)
    ownerWindow.addEventListener(type, onSafariGesture, capture);
  ownerWindow.addEventListener("blur", resetPointers);
  const mouseEvents = ["mousedown", "click", "dblclick"] as const;
  for (const type of mouseEvents)
    ownerWindow.addEventListener(type, onCompatibilityClick, capture);

  function removePreview() {
    shield?.remove();
    shield = undefined;
    anchor = undefined;
    preview?.observer.disconnect();
    preview?.box.remove();
    preview?.restoreAttributes();
    preview = undefined;
    appendOnInput = false;
    composing = false;
  }

  function syncPreview() {
    if (!preview) return;
    const { input, box } = preview;
    // Excalidraw keeps the scene-space text geometry in these inline styles,
    // including during pan and zoom. Only CSS overrides the real input's hit area.
    box.style.cssText = input.style.cssText;
    box.textContent = input.value || input.placeholder;
    box.toggleAttribute("data-empty", !input.value);
    positionShield();
  }

  function configureTextInput(input: HTMLTextAreaElement) {
    removePreview();
    const attributes = [
      "aria-label",
      "spellcheck",
      "autocorrect",
      "placeholder",
      "data-empty",
    ].map((name) => [name, input.getAttribute(name)] as const);
    const restoreAttributes = () => {
      for (const [name, value] of attributes) {
        if (value === null) input.removeAttribute(name);
        else input.setAttribute(name, value);
      }
    };
    input.setAttribute("aria-label", t("toolBar.text"));

    // Proofreading marks would appear in the full-canvas input, away from the preview.
    input.spellcheck = false;
    input.setAttribute("autocorrect", "off");
    input.placeholder = t("labels.pencilWrite");
    const box = host.ownerDocument.createElement("div");
    box.className = "scribble-preview";
    box.setAttribute("aria-hidden", "true");
    input.before(box);
    const observer = new MutationObserver(syncPreview);
    preview = { input, box, observer, restoreAttributes };
    shield = host.ownerDocument.createElement("div");
    shield.className = "palm-shield";
    shield.setAttribute("aria-hidden", "true");
    input.after(shield);
    const bounds = box.getBoundingClientRect();
    const selection = getApi()?.getAppState().editingTextElement;
    if (selection) anchor = { x: selection.x, y: selection.y };
    else rememberTip(bounds.left, bounds.top);
    observer.observe(host, {
      attributes: true,
      attributeFilter: ["data-palm-direction", "data-palm-size"],
    });
    observer.observe(input, { attributes: true, attributeFilter: ["style"] });
    syncPreview();
    markWriting();

    input.toggleAttribute("data-empty", !input.value);
  }

  const observer = new MutationObserver((changes) => {
    if (preview && !host.contains(preview.input)) removePreview();
    for (const change of changes) {
      for (const node of change.addedNodes) {
        if (
          node instanceof HTMLTextAreaElement &&
          node.matches(textSelector) &&
          host.contains(node)
        ) {
          configureTextInput(node);
        }
      }
    }
  });
  observer.observe(host, { childList: true, subtree: true });
  host
    .querySelectorAll<HTMLTextAreaElement>(textSelector)
    .forEach(configureTextInput);

  function onTextInput(event: Event) {
    const target = event.target;
    if (target instanceof HTMLTextAreaElement && target.matches(textSelector)) {
      target.toggleAttribute("data-empty", !target.value);

      markWriting();
      syncPreview();
    }
  }
  function beforeInput(event: InputEvent) {
    if (!isTextInput(event.target)) return;
    markWriting();
    if (
      appendOnInput &&
      !composing &&
      !event.isComposing &&
      event.inputType.startsWith("insert")
    ) {
      const input = event.target;
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  function onComposition(event: CompositionEvent) {
    if (!isTextInput(event.target)) return;
    if (event.type === "compositionstart" && appendOnInput) {
      event.target.setSelectionRange(
        event.target.value.length,
        event.target.value.length,
      );
    }
    composing = event.type !== "compositionend";
    // A composition can stay marked across a writing pause. Only new
    // composition/input activity invalidates taps; ending a session alone
    // does not mean a new stroke was written.
    if (composing || event.data) markWriting();
  }

  function onTextKey(event: KeyboardEvent) {
    if (event.isTrusted && isTextInput(event.target) && !event.isComposing)
      appendOnInput = false;
  }

  function commitText(input: HTMLTextAreaElement) {
    const api = getApi();
    if (!api || !host.contains(input)) return;
    markWriting();
    // Make the field ineligible for the soft keyboard during submission.
    // Keep normal Scribble input and the system keyboard available while writing.
    if (!composing) input.readOnly = true;
    app.text.textWysiwygSubmitHandler?.();
    if (api.getAppState().activeTool.type !== "text")
      api.setActiveTool({ type: "text" });
  }

  function fingerTap(point: { x: number; y: number }) {
    const api = getApi();
    if (!api) return;
    const input = preview?.input;
    const coords = viewportCoordsToSceneCoords(
      { clientX: point.x, clientY: point.y },
      api.getAppState(),
    );
    const hit = elementAtPoint(api, coords);
    if (fingerEdit && !hit) return; // A handle can sit outside the element.
    return () => {
      if (input && preview?.input !== input) return;
      const endExistingEdit = !!input && editingExistingText;
      if (input) commitText(input);
      if (!hit) {
        if (endExistingEdit) api.setActiveTool({ type: "selection" });
        if (
          endExistingEdit ||
          (!input && Object.keys(api.getAppState().selectedElementIds).length)
        )
          api.selection.clear({ captureUpdate: CaptureUpdateAction.NEVER });
        return;
      }
      if (!api.getSceneElements().some((element) => element.id === hit.id))
        return;

      flushSync(() => api.setActiveTool({ type: "selection" }));
      api.selection.select([hit.id], {
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    };
  }

  function onTextToolClick(event: MouseEvent) {
    if (!preview || !(event.target instanceof ownerWindow.Element)) return;
    const tool = event.target.closest('button[data-testid^="toolbar-"]');
    if (!tool) return;
    if (!tool.matches('[data-testid="toolbar-text"]')) {
      cancelPendingTap();
      app.text.textWysiwygSubmitHandler?.();
      return;
    }
    stop(event);
    commitText(preview.input);
  }

  host.addEventListener("pointerover", onShieldApproach, true);
  host.addEventListener("contextmenu", onCanvasContextMenu, true);
  host.addEventListener("input", onTextInput);

  host.addEventListener("keydown", onTextKey);
  host.addEventListener("beforeinput", beforeInput);
  host.addEventListener("compositionstart", onComposition);
  host.addEventListener("compositionend", onComposition);
  host.addEventListener("click", onTextToolClick, true);

  return () => {
    for (const type of pointerEvents)
      ownerWindow.removeEventListener(type, onPointer, true);
    for (const type of touchEvents)
      ownerWindow.removeEventListener(type, onTouch, true);
    for (const type of gestureEvents)
      ownerWindow.removeEventListener(type, onSafariGesture, true);
    ownerWindow.removeEventListener("blur", resetPointers);
    for (const type of mouseEvents)
      ownerWindow.removeEventListener(type, onCompatibilityClick, true);
    host.removeEventListener("pointerover", onShieldApproach, true);
    host.removeEventListener("contextmenu", onCanvasContextMenu, true);
    host.removeEventListener("input", onTextInput);
    host.removeEventListener("keydown", onTextKey);
    host.removeEventListener("beforeinput", beforeInput);
    host.removeEventListener("compositionstart", onComposition);
    host.removeEventListener("compositionend", onComposition);
    host.removeEventListener("click", onTextToolClick, true);
    removePreview();
    resetPointers();
    observer.disconnect();
  };
}
