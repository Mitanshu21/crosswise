// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { OrthographicCamera } from "three";
import { describe, expect, it, vi } from "vitest";
import { useOrbitControls } from "./OfficeScene";

describe("useOrbitControls", () => {
  it("still zooms after StrictMode unmounts and remounts it", () => {
    const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 300);
    camera.position.set(20, 21, 20);
    camera.zoom = 40;
    const canvas = document.createElement("canvas");
    const onChange = vi.fn();
    const { result, unmount } = renderHook(
      () => useOrbitControls(camera, canvas, { onStart: () => {}, onChange }),
      { wrapper: StrictMode },
    );
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, cancelable: true }));
    result.current.update(1 / 60);
    expect(camera.zoom).toBeGreaterThan(40);
    expect(onChange).toHaveBeenCalled();

    // Once gone, the canvas no longer drives the camera.
    unmount();
    const after = camera.zoom;
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, cancelable: true }));
    result.current.update(1 / 60);
    expect(camera.zoom).toBeCloseTo(after, 5);
  });

  it("keeps the office the right way up: no looking from under the floor or behind the walls", () => {
    const camera = new OrthographicCamera();
    const canvas = document.createElement("canvas");
    const { result } = renderHook(() =>
      useOrbitControls(camera, canvas, { onStart: () => {}, onChange: () => {} }),
    );
    expect(result.current.maxPolarAngle).toBeLessThan(Math.PI / 2);
    expect(result.current.minAzimuthAngle).toBeGreaterThan(0);
    expect(result.current.maxAzimuthAngle).toBeLessThan(Math.PI / 2);
  });
});
