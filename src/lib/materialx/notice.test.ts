import { describe, expect, it } from "vitest";
import { formatMtlxDowngradeNotice, formatMtlxFailureNotice, formatMtlxNotice } from "./notice";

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

describe("formatMtlxDowngradeNotice", () => {
  it("empty_input_answers_null", () => {
    expect(formatMtlxDowngradeNotice([])).toBeNull();
  });

  it("names_the_material_and_the_uniform_it_could_not_answer", () => {
    expect(
      formatMtlxDowngradeNotice([
        { material: "M_Gate", reason: "M_Gate declares no image for mtlximage1_file" },
      ]),
    ).toBe(
      "1 MaterialX material kept on the channel approximation (M_Gate declares no image for mtlximage1_file): M_Gate",
    );
  });

  it("dedupes_materials_and_reasons", () => {
    expect(
      formatMtlxDowngradeNotice([
        { material: "M_B", reason: "cannot answer mtlximage1_file" },
        { material: "M_A", reason: "cannot answer mtlximage1_file" },
      ]),
    ).toBe(
      "2 MaterialX materials kept on the channel approximation (cannot answer mtlximage1_file): M_A, M_B",
    );
  });
});

describe("formatMtlxFailureNotice", () => {
  it("empty_input_answers_null", () => {
    expect(formatMtlxFailureNotice([])).toBeNull();
  });

  it("a_single_document_reads_singular", () => {
    expect(formatMtlxFailureNotice(["King_mat.mtlx"])).toBe(
      "1 MaterialX document could not be read: King_mat.mtlx",
    );
  });

  it("several_documents_read_plural_and_sorted", () => {
    expect(formatMtlxFailureNotice(["b.mtlx", "a.mtlx"])).toBe(
      "2 MaterialX documents could not be read: a.mtlx, b.mtlx",
    );
  });

  it("caps_at_three_names", () => {
    expect(formatMtlxFailureNotice(["d.mtlx", "b.mtlx", "a.mtlx", "c.mtlx"])).toBe(
      "4 MaterialX documents could not be read: a.mtlx, b.mtlx, c.mtlx, …",
    );
  });
});
