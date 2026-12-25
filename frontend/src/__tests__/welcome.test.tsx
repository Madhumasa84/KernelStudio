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

  it("keeps the coding-agent command available when the provider allows it", () => {
    set({ info: { capabilities: { features: { agents: { enabled: true } } } } as any });
    expect(commands().some((command) => command.id === "view.agents")).toBe(true);
  });
});
