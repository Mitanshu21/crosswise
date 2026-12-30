// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { PerspectiveCamera } from "three";
import { describe, expect, it, vi } from "vitest";
import { useOrbitControls } from "./AgentScene";

describe("useOrbitControls", () => {
  it("still zooms after StrictMode unmounts and remounts it", () => {
    const camera = new PerspectiveCamera();
    camera.position.set(0, 9, 12);
    const canvas = document.createElement("canvas");
    const onChange = vi.fn();
    const { result, unmount } = renderHook(
      () => useOrbitControls(camera, canvas, { onStart: () => {}, onChange }),
      { wrapper: StrictMode },
    );
    const before = camera.position.length();
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, cancelable: true }));
    result.current.update(1 / 60);
    expect(camera.position.length()).toBeLessThan(before - 0.5);
    expect(onChange).toHaveBeenCalled();

    // Once gone, the canvas no longer drives the camera.
    unmount();
    const after = camera.position.length();
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, cancelable: true }));
    result.current.update(1 / 60);
    expect(camera.position.length()).toBeCloseTo(after, 5);
  });
});
