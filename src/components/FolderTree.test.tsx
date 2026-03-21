import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as tauri from "@tauri-apps/api/core";
import { FolderTree } from "./FolderTree";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

describe("FolderTree", () => {
  beforeEach(() => {
    vi.mocked(tauri.invoke).mockReset();
  });

  it("shows a hint when no root folder is open", () => {
    render(
      <FolderTree
        rootPath={null}
        selectedFolderPath={null}
        onSelectFolder={vi.fn()}
      />,
    );
    expect(screen.getByText(/Open a folder to browse/i)).toBeInTheDocument();
  });

  it("loads subfolders for the root and expands the chevron", async () => {
    const user = userEvent.setup();
    vi.mocked(tauri.invoke).mockResolvedValue([
      { name: "sub", path: "/root/sub", isDirectory: true },
    ]);

    render(
      <FolderTree
        rootPath="/root"
        selectedFolderPath="/root"
        onSelectFolder={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("list_directory", {
        path: "/root",
      });
    });

    expect(await screen.findByText("sub")).toBeInTheDocument();

    const rootChevron = screen.getByRole("button", { name: "▼" });
    expect(rootChevron).toHaveAttribute("aria-expanded", "true");

    await user.click(rootChevron);
    const collapsedRoot = screen.getByRole("button", { name: "▶" });
    expect(collapsedRoot).toHaveAttribute("aria-expanded", "false");
  });
});
