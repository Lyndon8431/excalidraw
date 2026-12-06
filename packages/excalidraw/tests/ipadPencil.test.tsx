import React from "react";
import { vi } from "vitest";

import { pointFrom, type LocalPoint } from "@excalidraw/math";
import { UI } from "./helpers/ui";
import { API } from "./helpers/api";
import { Excalidraw } from "../index";
import { act, fireEvent, render } from "./test-utils";

describe("iPad Pencil session", () => {
  afterEach(() => vi.restoreAllMocks());

  it("requires a pen on an iPad, and releases the input adapter in view mode", async () => {
    const { container } = await render(<Excalidraw />);
    const editor = container.querySelector(".excalidraw")!;
    const over = (pointerType: string) =>
      fireEvent.pointerOver(editor, { pointerType });

    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("desktop");
    over("pen");
    expect(editor.hasAttribute("data-ipad-pencil")).toBe(false);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPad");
    over("touch");
    expect(editor.hasAttribute("data-ipad-pencil")).toBe(false);
    over("pen");
    expect(editor.hasAttribute("data-ipad-pencil")).toBe(true);
    act(() => window.h.setState({ viewModeEnabled: true }));
    expect(editor.hasAttribute("data-ipad-pencil")).toBe(false);
  });

  it("mirrors native text input at the element, and removes the writing overlay on submit", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPad");
    const { container } = await render(<Excalidraw />);
    const editor = container.querySelector(".excalidraw")!;
    fireEvent.pointerOver(editor, { pointerType: "pen" });
    await act(async () => {
      window.h.app.text.startTextEditing({
        sceneX: 120,
        sceneY: 80,
        textElement: null,
      });
    });
    const field = editor.querySelector<HTMLTextAreaElement>(
      "textarea.excalidraw-wysiwyg",
    )!;
    expect(field.getAttribute("autocorrect")).toBe("off");
    fireEvent.input(field, { target: { value: "随手写" } });
    expect(editor.querySelector(".scribble-preview")?.textContent).toBe(
      "随手写",
    );
    await act(async () => {
      window.h.app.text.textWysiwygSubmitHandler?.();
    });
    expect(editor.querySelector(".palm-shield")).toBeNull();
    expect(editor.querySelector(".scribble-preview")).toBeNull();
    expect(
      window.h.elements.some(
        (el) => el.type === "text" && el.text === "随手写",
      ),
    ).toBe(true);
  });

  it("partially erases a crossed pen stroke and preserves other elements", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPad");
    const { container } = await render(<Excalidraw />);
    const canvas =
      container.querySelector<HTMLCanvasElement>("canvas.interactive")!;
    fireEvent.pointerOver(canvas, { pointerType: "pen" });
    const ink = API.createElement({
      type: "freedraw",
      x: 0,
      y: 50,
      width: 100,
      height: 0,
      points: [pointFrom<LocalPoint>(0, 0), pointFrom<LocalPoint>(100, 0)],
    });
    const rectangle = API.createElement({
      type: "rectangle",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });
    API.setElements([ink, rectangle]);
    act(() => {
      window.h.app.setActiveTool({ type: "eraser" });
      window.h.setState({ pencilPartialEraser: true });
    });
    canvas.setPointerCapture = vi.fn();
    for (const type of ["pointerdown", "pointerup"]) {
      fireEvent(
        canvas,
        new PointerEvent(type, {
          bubbles: true,
          pointerType: "pen",
          pointerId: 2,
          button: 0,
          clientX: 50,
          clientY: 50,
        }),
      );
    }
    const elements = window.h.app.api.getSceneElements();
    expect(elements.filter((el) => el.type === "freedraw")).toHaveLength(2);
    expect(elements.find((el) => el.id === rectangle.id)).toEqual(rectangle);
  });

  it("reopens the native image picker from the active toolbar button after cancellation", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPad");
    const { container } = await render(<Excalidraw />);
    const editor = container.querySelector(".excalidraw")!;
    fireEvent.pointerOver(editor, { pointerType: "pen" });
    const picker = editor.querySelector<HTMLInputElement>(
      ".pencil-image-picker",
    )!;
    const open = vi.spyOn(picker, "click").mockImplementation(() => {});
    UI.clickExtraTool("image");
    fireEvent(picker, new Event("cancel"));
    expect(window.h.state.activeTool.type).toBe("image");
    UI.clickExtraTool("image");
    expect(open).toHaveBeenCalledTimes(2);
  });
});
