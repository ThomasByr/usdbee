import { describe, expect, it } from "vitest";

import { contentBoxBounds, fitDropdownMenu } from "./dropdownMenuFit";

describe("fitDropdownMenu", () => {
  it("fits to the right when there is room", () => {
    const result = fitDropdownMenu({
      triggerLeft: 100,
      triggerRight: 168,
      boundsLeft: 0,
      boundsRight: 400,
      desiredWidth: 120,
    });

    expect(result).toEqual({ alignRight: false, maxWidth: 120 });
  });

  it("right-aligns when only the left side has room", () => {
    const result = fitDropdownMenu({
      triggerLeft: 330,
      triggerRight: 398,
      boundsLeft: 0,
      boundsRight: 400,
      desiredWidth: 90,
    });

    expect(result).toEqual({ alignRight: true, maxWidth: 90 });
  });

  it("right-aligns and clamps to left space when neither side fits near the right", () => {
    const result = fitDropdownMenu({
      triggerLeft: 330,
      triggerRight: 398,
      boundsLeft: 0,
      boundsRight: 400,
      desiredWidth: 395,
    });

    expect(result).toEqual({ alignRight: true, maxWidth: 390 });
  });

  it("left-aligns and clamps to right space when neither side fits near the left", () => {
    const result = fitDropdownMenu({
      triggerLeft: 10,
      triggerRight: 78,
      boundsLeft: 0,
      boundsRight: 400,
      desiredWidth: 395,
    });

    expect(result).toEqual({ alignRight: false, maxWidth: 382 });
  });

  it("clamps to the trigger width when the desired width is smaller", () => {
    const result = fitDropdownMenu({
      triggerLeft: 100,
      triggerRight: 200,
      boundsLeft: 0,
      boundsRight: 400,
      desiredWidth: 40,
    });

    expect(result).toEqual({ alignRight: false, maxWidth: 100 });
  });

  it("respects a custom margin", () => {
    const result = fitDropdownMenu({
      triggerLeft: 100,
      triggerRight: 160,
      boundsLeft: 0,
      boundsRight: 200,
      desiredWidth: 85,
      margin: 20,
    });

    expect(result).toEqual({ alignRight: true, maxWidth: 85 });
  });

  it("rounds fractional widths up", () => {
    const result = fitDropdownMenu({
      triggerLeft: 100,
      triggerRight: 168,
      boundsLeft: 0,
      boundsRight: 400,
      desiredWidth: 120.4,
    });

    expect(result).toEqual({ alignRight: false, maxWidth: 121 });
  });
});

describe("contentBoxBounds", () => {
  it("leaves a plain box unchanged", () => {
    expect(
      contentBoxBounds({
        left: 10,
        right: 410,
        borderLeft: 0,
        borderRight: 0,
        paddingLeft: 0,
        paddingRight: 0,
        scrollbarWidth: 0,
      }),
    ).toEqual({ left: 10, right: 410 });
  });

  it("insets by padding", () => {
    expect(
      contentBoxBounds({
        left: 10,
        right: 410,
        borderLeft: 0,
        borderRight: 0,
        paddingLeft: 12,
        paddingRight: 12,
        scrollbarWidth: 0,
      }),
    ).toEqual({ left: 22, right: 398 });
  });

  it("insets by border and padding", () => {
    expect(
      contentBoxBounds({
        left: 10,
        right: 410,
        borderLeft: 2,
        borderRight: 3,
        paddingLeft: 4,
        paddingRight: 5,
        scrollbarWidth: 0,
      }),
    ).toEqual({ left: 16, right: 402 });
  });

  it("insets by scrollbar width", () => {
    expect(
      contentBoxBounds({
        left: 10,
        right: 410,
        borderLeft: 0,
        borderRight: 0,
        paddingLeft: 12,
        paddingRight: 12,
        scrollbarWidth: 15,
      }),
    ).toEqual({ left: 22, right: 383 });
  });

  it("treats negative scrollbar width as 0", () => {
    expect(
      contentBoxBounds({
        left: 10,
        right: 410,
        borderLeft: 1,
        borderRight: 1,
        paddingLeft: 5,
        paddingRight: 5,
        scrollbarWidth: -20,
      }),
    ).toEqual({ left: 16, right: 404 });
  });

  it("clamps right to left when the box collapses", () => {
    expect(
      contentBoxBounds({
        left: 100,
        right: 120,
        borderLeft: 5,
        borderRight: 5,
        paddingLeft: 20,
        paddingRight: 20,
        scrollbarWidth: 15,
      }),
    ).toEqual({ left: 125, right: 125 });
  });
});
