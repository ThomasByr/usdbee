import { describe, expect, it } from "vitest";
import { formatMtlxNotice } from "./notice";

describe("formatMtlxNotice", () => {
  it("empty_input_answers_null", () => {
    expect(formatMtlxNotice([])).toBeNull();
  });

  it("one_line_for_several_materials", () => {
    expect(
      formatMtlxNotice([
        { material: "M_King_B", ignored: ["noise"] },
        { material: "M_Queen_W", ignored: ["ramp", "base_color"] },
      ]),
    ).toBe("2 MaterialX materials approximated (base_color, noise, ramp): M_King_B, M_Queen_W");
  });

  it("a_single_material_reads_singular", () => {
    expect(formatMtlxNotice([{ material: "M_Noise", ignored: ["noise"] }])).toBe(
      "1 MaterialX material approximated (noise): M_Noise",
    );
  });

  it("three_materials_fit_without_an_ellipsis", () => {
    expect(
      formatMtlxNotice([
        { material: "M_C", ignored: ["noise"] },
        { material: "M_A", ignored: ["noise"] },
        { material: "M_B", ignored: ["ramp"] },
      ]),
    ).toBe("3 MaterialX materials approximated (noise, ramp): M_A, M_B, M_C");
  });

  it("caps_at_three_names_and_three_node_types", () => {
    expect(
      formatMtlxNotice([
        { material: "M_4", ignored: ["ramp"] },
        { material: "M_2", ignored: ["noise"] },
        { material: "M_1", ignored: ["base_color"] },
        { material: "M_3", ignored: ["image"] },
      ]),
    ).toBe("4 MaterialX materials approximated (base_color, image, noise, …): M_1, M_2, M_3, …");
  });

  it("node_types_are_deduped_and_sorted", () => {
    expect(
      formatMtlxNotice([
        { material: "M_A", ignored: ["ramp", "noise"] },
        { material: "M_B", ignored: ["noise", "base_color"] },
      ]),
    ).toBe("2 MaterialX materials approximated (base_color, noise, ramp): M_A, M_B");
  });
});
