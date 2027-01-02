// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import RunFailureNotice from "../RunFailureNotice";

describe("RunFailureNotice", () => {
  const guide = { title: "UniProt did not answer in time", message: "This is not a problem with your variant.", canRetry: true };

  it("names the cause and runs the query again on request", () => {
    const onRetry = vi.fn();
    render(<RunFailureNotice guide={guide} error="raw text" onRetry={onRetry} onDismiss={() => {}} />);

    expect(screen.getByText(guide.title)).toBeTruthy();
    expect(screen.getByText(guide.message)).toBeTruthy();
    expect(screen.queryByText("raw text")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("offers no retry when the same query would fail again, or when the fields have changed", () => {
    const { rerender } = render(<RunFailureNotice guide={{ ...guide, canRetry: false }} error="" onRetry={() => {}} onDismiss={() => {}} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    rerender(<RunFailureNotice guide={guide} error="" onRetry={null} onDismiss={() => {}} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows the plain error, without its internal prefix, when nothing is known about the cause", () => {
    render(<RunFailureNotice guide={null} error="Analysis query error: Something broke" onRetry={null} onDismiss={() => {}} />);
    expect(screen.getByText("Analysis failed")).toBeTruthy();
    expect(screen.getByText("Something broke")).toBeTruthy();
  });
});
