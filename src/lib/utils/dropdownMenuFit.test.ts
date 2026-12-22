import { describe, expect, it } from "vitest";

import { fitDropdownMenu } from "./dropdownMenuFit";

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
