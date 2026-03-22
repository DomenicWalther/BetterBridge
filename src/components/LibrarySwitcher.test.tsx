import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LibrarySwitcher } from "./LibrarySwitcher";

describe("LibrarySwitcher", () => {
  it("shows current basename and full path", () => {
    render(
      <LibrarySwitcher
        currentRoot="/foo/bar"
        recentBelow={[]}
        onSelectRecent={vi.fn()}
        errorMessage={null}
      />,
    );
    expect(screen.getByText("bar")).toBeInTheDocument();
    expect(screen.getByTitle("/foo/bar")).toBeInTheDocument();
  });

  it("lists recent roots with basename", () => {
    render(
      <LibrarySwitcher
        currentRoot="/a"
        recentBelow={["/other/lib"]}
        onSelectRecent={vi.fn()}
        errorMessage={null}
      />,
    );
    expect(screen.getByText("lib")).toBeInTheDocument();
  });

  it("calls onSelectRecent when a recent row is clicked", async () => {
    const user = userEvent.setup();
    const onSelectRecent = vi.fn();
    render(
      <LibrarySwitcher
        currentRoot="/a"
        recentBelow={["/other/lib"]}
        onSelectRecent={onSelectRecent}
        errorMessage={null}
      />,
    );
    await user.click(screen.getByRole("button", { name: /open library lib/i }));
    expect(onSelectRecent).toHaveBeenCalledWith("/other/lib");
  });

  it("shows error in alert region", () => {
    render(
      <LibrarySwitcher
        currentRoot="/a"
        recentBelow={[]}
        onSelectRecent={vi.fn()}
        errorMessage="Cannot read"
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Cannot read");
  });
});
