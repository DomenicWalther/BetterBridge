import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as tauri from "@tauri-apps/api/core";
import { FileList } from "./FileList";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((path: string) => `asset://localhost${path}`),
}));

/** Fire as intersecting immediately so ThumbnailCell requests thumbnails in tests. */
class IntersectionObserverMock implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin = "";
  readonly thresholds: ReadonlyArray<number> = [];
  constructor(private readonly cb: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.cb(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this,
    );
  }
  disconnect() {}
  takeRecords() {
    return [];
  }
  unobserve() {}
}

describe("FileList", () => {
  beforeEach(() => {
    vi.mocked(tauri.invoke).mockReset();
    global.IntersectionObserver =
      IntersectionObserverMock as unknown as typeof IntersectionObserver;
  });

  it("prompts to select a folder when folderPath is null", () => {
    render(<FileList folderPath={null} />);
    expect(
      screen.getByText(/Select a folder in the sidebar/i),
    ).toBeInTheDocument();
  });

  it("lists files from invoke and separates image count from other files", async () => {
    vi.mocked(tauri.invoke).mockResolvedValue([
      { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
      { name: "notes.txt", path: "/tmp/notes.txt", isDirectory: false },
    ]);

    render(<FileList folderPath="/tmp" />);

    await waitFor(() => {
      expect(screen.getByText("a.jpg")).toBeInTheDocument();
    });

    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.getByText(/1 image/)).toBeInTheDocument();
    expect(screen.getByText(/1 other file/)).toBeInTheDocument();
  });

  it("shows an error message when invoke fails", async () => {
    vi.mocked(tauri.invoke).mockRejectedValue(new Error("Cannot read directory"));

    render(<FileList folderPath="/nope" />);

    await waitFor(() => {
      expect(screen.getByText(/Cannot read directory/)).toBeInTheDocument();
    });
  });

  it("calls ensure_thumbnail for each image and shows an accessible thumbnail", async () => {
    vi.mocked(tauri.invoke).mockImplementation(
      async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "list_directory") {
          return [
            { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          ];
        }
        if (cmd === "ensure_thumbnail") {
          expect(args?.path).toBe("/tmp/a.jpg");
          return "/cache/a.jpg";
        }
        throw new Error(`unexpected invoke: ${cmd}`);
      },
    );

    render(<FileList folderPath="/tmp" />);

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("ensure_thumbnail", {
        path: "/tmp/a.jpg",
      });
    });

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "Thumbnail of a.jpg" });
      expect(img.getAttribute("src")).toContain("asset://localhost");
    });
  });

  it("does not call ensure_thumbnail for non-image files", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [
          { name: "notes.txt", path: "/tmp/notes.txt", isDirectory: false },
        ];
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" />);

    await waitFor(() => {
      expect(screen.getByText("notes.txt")).toBeInTheDocument();
    });

    const thumbCalls = vi.mocked(tauri.invoke).mock.calls.filter(
      (c) => c[0] === "ensure_thumbnail",
    );
    expect(thumbCalls).toHaveLength(0);
  });

  it("still shows the filename when thumbnail generation fails", async () => {
    vi.mocked(tauri.invoke).mockImplementation(
      async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "list_directory") {
          return [
            { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          ];
        }
        if (cmd === "ensure_thumbnail") {
          expect(args?.path).toBe("/tmp/a.jpg");
          throw new Error("decode failed");
        }
        throw new Error(`unexpected invoke: ${cmd}`);
      },
    );

    render(<FileList folderPath="/tmp" />);

    await waitFor(() => {
      expect(screen.getByText("a.jpg")).toBeInTheDocument();
    });

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });
});
