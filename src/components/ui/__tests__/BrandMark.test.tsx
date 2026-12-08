// @vitest-environment jsdom
import React from "react";
import { render } from "@testing-library/react";
import { describe, it, expect } from "vitest";
import { BrandMark } from "../BrandMark";

describe("BrandMark", () => {
  it("is decorative: hidden from assistive tech and out of the tab order", () => {
    const { container } = render(<BrandMark size={32} />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveAttribute("focusable", "false");
  });


});
