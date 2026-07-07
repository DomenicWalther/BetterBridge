import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as tauri from "@tauri-apps/api/core";
import { FileList } from "./FileList";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((path: string) => `asset://localhost${path}`),
}));

/** IntersectionObserver mock for tests that still install it (no-op; filmstrip loads without viewport gating). */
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

/** Wait until `ensure_preview` has been scheduled so keyboard listeners + effects have settled. */
const waitForEnsurePreviewPrefetch = async (minCount: number) => {
  await waitFor(() => {
    expect(
      vi.mocked(tauri.invoke).mock.calls.filter((c) => c[0] === "ensure_preview").length,
    ).toBeGreaterThanOrEqual(minCount);
  });
};

describe("FileList", () => {
  beforeEach(() => {
    vi.mocked(tauri.invoke).mockReset();
    globalThis.IntersectionObserver =
      IntersectionObserverMock as unknown as typeof IntersectionObserver;
  });

  it("prompts to select a folder when folderPath is null", () => {
    render(<FileList folderPath={null} libraryRoot={null} />);
    expect(
      screen.getByText(/Select a folder in the sidebar/i),
    ).toBeInTheDocument();
  });

  it("lists files from invoke and separates image count from other files", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [
          { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          { name: "notes.txt", path: "/tmp/notes.txt", isDirectory: false },
        ];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/a.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "get_ratings") {
        return [];
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select a\.jpg/i }),
      ).toBeInTheDocument();
    });

    // Non-image files are collapsed by default; only the count is shown.
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    expect(screen.getByText(/1 image/)).toBeInTheDocument();
    expect(screen.getByText(/1 other file/)).toBeInTheDocument();
  });

  it("lets the user show the other files list and hide it again", async () => {
    const user = userEvent.setup();
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [
          { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          { name: "notes.txt", path: "/tmp/notes.txt", isDirectory: false },
        ];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/a.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "get_ratings") {
        return [];
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /show other files list/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /show other files list/i }),
    );
    expect(screen.getByText("notes.txt")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /hide other files list/i }),
    );
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
  });

  it("shows an error message when invoke fails", async () => {
    vi.mocked(tauri.invoke).mockRejectedValue(new Error("Cannot read directory"));

    render(<FileList folderPath="/nope" libraryRoot="/nope" />);

    await waitFor(() => {
      expect(screen.getByText(/Cannot read directory/)).toBeInTheDocument();
    });
  });

  it("calls ensure_thumbnail for each image and shows an accessible thumbnail", async () => {
    vi.mocked(tauri.invoke).mockImplementation(
      async (cmd: string, args?: unknown) => {
        if (cmd === "list_directory") {
          return [
            { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          ];
        }
        if (cmd === "ensure_thumbnail") {
          expect(
            args && typeof args === "object" && "path" in args
              ? (args as { path: string }).path
              : undefined,
          ).toBe("/tmp/a.jpg");
          return "/cache/a.jpg";
        }
        if (cmd === "ensure_preview") {
          expect(
            args && typeof args === "object" && "path" in args
              ? (args as { path: string }).path
              : undefined,
          ).toBe("/tmp/a.jpg");
          return "/cache/preview.jpg";
        }
        if (cmd === "get_ratings") {
          return [];
        }
        throw new Error(`unexpected invoke: ${cmd}`);
      },
    );

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("ensure_thumbnail", {
        path: "/tmp/a.jpg",
      });
    });
    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("ensure_preview", {
        path: "/tmp/a.jpg",
      });
    });

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "Preview of a.jpg" });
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

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(screen.getByText(/1 other file/)).toBeInTheDocument();
    });

    const thumbCalls = vi.mocked(tauri.invoke).mock.calls.filter(
      (c) => c[0] === "ensure_thumbnail",
    );
    expect(thumbCalls).toHaveLength(0);
  });

  it("still shows the filename when thumbnail generation fails", async () => {
    vi.mocked(tauri.invoke).mockImplementation(
      async (cmd: string, args?: unknown) => {
        if (cmd === "list_directory") {
          return [
            { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          ];
        }
        if (cmd === "ensure_thumbnail") {
          expect(
            args && typeof args === "object" && "path" in args
              ? (args as { path: string }).path
              : undefined,
          ).toBe("/tmp/a.jpg");
          throw new Error("decode failed");
        }
        if (cmd === "ensure_preview") {
          throw new Error("preview decode failed");
        }
        if (cmd === "get_ratings") {
          return [];
        }
        throw new Error(`unexpected invoke: ${cmd}`);
      },
    );

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select a\.jpg/i }),
      ).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(
        screen.getByRole("img", { name: "Preview of a.jpg" }),
      ).toBeInTheDocument();
    });
    const filmstrip = screen.getByRole("region", { name: /image filmstrip/i });
    expect(within(filmstrip).queryByRole("img")).not.toBeInTheDocument();
  });

  it("calls get_ratings and set_rating when a star is clicked", async () => {
    const user = userEvent.setup();
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [{ name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false }];
      }
      if (cmd === "get_ratings") {
        return [];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/a.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "set_rating") {
        return;
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("get_ratings", {
        args: {
          rootPath: "/tmp",
          paths: ["/tmp/a.jpg"],
        },
      });
    });

    await user.click(screen.getByRole("button", { name: /rate 5 stars/i }));

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("set_rating", {
        args: {
          rootPath: "/tmp",
          path: "/tmp/a.jpg",
          stars: 5,
        },
      });
    });
  });

  it("keyboard digit calls set_rating and preventDefault when handled", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [{ name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false }];
      }
      if (cmd === "get_ratings") {
        return [];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/a.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "set_rating") {
        return;
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select a\.jpg/i }),
      ).toBeInTheDocument();
    });

    await waitForEnsurePreviewPrefetch(1);

    const ev = new KeyboardEvent("keydown", {
      code: "Digit4",
      bubbles: true,
      cancelable: true,
    });
    const preventSpy = vi.spyOn(ev, "preventDefault");
    window.dispatchEvent(ev);

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("set_rating", {
        args: {
          rootPath: "/tmp",
          path: "/tmp/a.jpg",
          stars: 4,
        },
      });
    });
    expect(preventSpy).toHaveBeenCalled();
  });

  it("keyboard Digit0 calls set_rating with stars 0", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [{ name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false }];
      }
      if (cmd === "get_ratings") {
        return [];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/a.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "set_rating") {
        return;
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select a\.jpg/i }),
      ).toBeInTheDocument();
    });

    await waitForEnsurePreviewPrefetch(1);

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Digit0",
        bubbles: true,
        cancelable: true,
      }),
    );

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("set_rating", {
        args: {
          rootPath: "/tmp",
          path: "/tmp/a.jpg",
          stars: 0,
        },
      });
    });
  });

  it("does not handle keyboard shortcuts when an input is focused", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [{ name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false }];
      }
      if (cmd === "get_ratings") {
        return [];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/a.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "set_rating") {
        return;
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select a\.jpg/i }),
      ).toBeInTheDocument();
    });

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    const ev = new KeyboardEvent("keydown", {
      code: "Digit3",
      bubbles: true,
      cancelable: true,
    });
    const preventSpy = vi.spyOn(ev, "preventDefault");
    window.dispatchEvent(ev);

    expect(preventSpy).not.toHaveBeenCalled();
    const setCalls = vi.mocked(tauri.invoke).mock.calls.filter((c) => c[0] === "set_rating");
    expect(setCalls).toHaveLength(0);
    input.remove();
  });

  it("keeps selection when set_rating fails after keyboard rating", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [
          { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          { name: "b.jpg", path: "/tmp/b.jpg", isDirectory: false },
        ];
      }
      if (cmd === "get_ratings") {
        return [];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/thumb.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "set_rating") {
        throw new Error("disk full");
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select a\.jpg/i }),
      ).toBeInTheDocument();
    });

    await waitForEnsurePreviewPrefetch(2);

    const ev = new KeyboardEvent("keydown", {
      code: "Digit2",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(ev);

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("set_rating", {
        args: {
          rootPath: "/tmp",
          path: "/tmp/a.jpg",
          stars: 2,
        },
      });
    });

    expect(
      screen.getByRole("button", { name: /select a\.jpg/i }),
    ).toHaveAttribute("aria-current", "true");
  });

  it("does not advance selection on last image after successful keyboard rating", async () => {
    vi.mocked(tauri.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        return [
          { name: "a.jpg", path: "/tmp/a.jpg", isDirectory: false },
          { name: "b.jpg", path: "/tmp/b.jpg", isDirectory: false },
        ];
      }
      if (cmd === "get_ratings") {
        return [];
      }
      if (cmd === "ensure_thumbnail") {
        return "/cache/thumb.jpg";
      }
      if (cmd === "ensure_preview") {
        return "/cache/preview.jpg";
      }
      if (cmd === "set_rating") {
        return;
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<FileList folderPath="/tmp" libraryRoot="/tmp" />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select b\.jpg/i }),
      ).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: /select b\.jpg/i }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /select b\.jpg/i }),
      ).toHaveAttribute("aria-current", "true");
    });

    await waitForEnsurePreviewPrefetch(2);

    const ev = new KeyboardEvent("keydown", {
      code: "Digit5",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(ev);

    await waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith("set_rating", {
        args: {
          rootPath: "/tmp",
          path: "/tmp/b.jpg",
          stars: 5,
        },
      });
    });

    expect(
      screen.getByRole("button", { name: /select b\.jpg/i }),
    ).toHaveAttribute("aria-current", "true");
  });
});
