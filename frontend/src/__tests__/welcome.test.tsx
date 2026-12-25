import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { commands } from "../lib/commands";
import { ActivityBar } from "../views/Chrome";
import { Welcome } from "../views/Welcome";
import { set } from "../lib/store";

afterEach(() => set({ info: {}, agentsOpen: false }));

describe("welcome onboarding", () => {
  it("puts the first project, files, and terminal steps first", () => {
    const html = renderToStaticMarkup(createElement(Welcome));
    expect(html.indexOf("Create a starter project")).toBeLessThan(html.indexOf("Browse files"));
    expect(html.indexOf("Browse files")).toBeLessThan(html.indexOf("New terminal"));
  });

  it("states how far a platform is verified in one line, with the record of the checks folded away", () => {
    set({ info: { capabilities: { display_name: "Jupyter", validation: { status: "partial", evidence: ["Verified in JupyterLab 4.6.7.", "Not verified in VS Code."] } } } as any });
    const el = document.createElement("div");
    const root = createRoot(el);
    flushSync(() => root.render(createElement(Welcome)));
    const bar = el.querySelector(".ks-info-bar")!, record = bar.querySelector("details")!;
    expect(bar.textContent).toContain("Jupyter support is partially verified.");
    expect(record.open).toBe(false);
    expect(record.querySelector("summary")!.textContent).toBe("What was checked");
    expect(record.textContent).toContain("Verified in JupyterLab 4.6.7. Not verified in VS Code.");
    root.unmount();
  });

  it("disables coding agents in the welcome page and activity bar when the provider disables them", () => {
    set({
      info: {
        capabilities: {
          features: { agents: { enabled: false, reason: "Disabled on this runtime." } },
        },
      } as any,
    });

    const welcome = document.createElement("div");
    const welcomeRoot = createRoot(welcome);
    flushSync(() => welcomeRoot.render(createElement(Welcome)));
    const welcomeButton = welcome.querySelector<HTMLButtonElement>('button[aria-label="Coding agents"]');
    expect(welcomeButton?.disabled).toBe(true);
    expect(welcomeButton?.title).toBe("Disabled on this runtime.");
    expect(welcome.textContent).toContain("Disabled on this runtime.");
    welcomeRoot.unmount();

    const activityBar = document.createElement("div");
    const activityRoot = createRoot(activityBar);
    flushSync(() => activityRoot.render(createElement(ActivityBar)));
    const activityButton = activityBar.querySelector<HTMLButtonElement>('button[aria-label="Coding agents"]');
    expect(activityButton?.disabled).toBe(true);
    expect(activityButton?.title).toBe("Disabled on this runtime.");
    expect(commands().some((command) => command.id === "view.agents")).toBe(false);
    activityRoot.unmount();
  });

  it("offers to open a repository only where Git and the terminal are available", () => {
    const button = () => {
      const el = document.createElement("div");
      const root = createRoot(el);
      flushSync(() => root.render(createElement(Welcome)));
      const b = [...el.querySelectorAll("button")].find((x) => x.textContent?.includes("Open a GitHub repository"));
      root.unmount();
      return b;
    };
    expect(button()?.disabled).toBe(false);
    set({ info: { capabilities: { features: { terminal: { enabled: false, reason: "No terminal on this runtime." } } } } as any });
    expect(button()?.disabled).toBe(true);
    expect(button()?.title).toBe("No terminal on this runtime.");
    set({ info: { capabilities: { features: { git: { enabled: false, reason: "Git is turned off." } } } } as any });
    expect(button()?.title).toBe("Git is turned off.");
  });

  it("lists session limits and what is kept as sentences, without labels", () => {
    const limits = ["Sessions stop after 12 hours.", "GPU time has a weekly quota."];
    const notes = ["/kaggle/working is saved only with a version."];
    set({ info: { capabilities: { session_limits: limits, persistence: { workspace_persists: false, notes } } } as any });
    const el = document.createElement("div");
    const root = createRoot(el);
    flushSync(() => root.render(createElement(Welcome)));
    const section = [...el.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent === "Session and persistence");
    expect([...(section?.querySelectorAll("li") ?? [])].map((li) => li.textContent)).toEqual([...limits, ...notes]);
    root.unmount();
    // A provider with nothing to say has no such section.
    set({ info: { capabilities: { session_limits: [], persistence: { workspace_persists: true, notes: [] } } } as any });
    expect(renderToStaticMarkup(createElement(Welcome))).not.toContain("Session and persistence");
  });

  it("keeps the coding-agent command available when the provider allows it", () => {
    set({ info: { capabilities: { features: { agents: { enabled: true } } } } as any });
    expect(commands().some((command) => command.id === "view.agents")).toBe(true);
  });
});
