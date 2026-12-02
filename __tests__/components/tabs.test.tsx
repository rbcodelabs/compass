// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { DecisionEvidenceTabs } from "@/components/decisions/decision-evidence-tabs";
import { TabBadge, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

afterEach(cleanup);

function renderTabs(orientation?: "vertical") {
  return render(
    <Tabs defaultValue="a" orientation={orientation}>
      <TabsList aria-label="Sections">
        <TabsTrigger value="a">Alpha <TabBadge>7</TabBadge></TabsTrigger>
        <TabsTrigger value="b">Beta</TabsTrigger>
        <TabsTrigger value="c" disabled>Gamma</TabsTrigger>
      </TabsList>
      <TabsContent value="a">Alpha panel</TabsContent>
      <TabsContent value="b">Beta panel</TabsContent>
    </Tabs>
  );
}

describe("Tabs primitive", () => {
  it("renders the segmented track and raised active chip tokens", () => {
    renderTabs();
    const list = screen.getByRole("tablist");
    expect(list).toHaveClass("bg-surface-inset", "rounded-[10px]", "p-[3px]", "w-fit", "max-w-full");
    expect(list).not.toHaveAttribute("data-variant");
    const active = screen.getByRole("tab", { name: /Alpha/ });
    expect(active).toHaveClass("data-active:bg-surface-panel", "data-active:text-foreground", "rounded-[7px]");
  });

  it("never wraps or squeezes triggers, and scrolls the list horizontally", () => {
    renderTabs();
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).toHaveClass("whitespace-nowrap", "shrink-0");
      expect(tab).not.toHaveClass("flex-1");
    }
    expect(screen.getByRole("tablist").className).toContain("overflow-x-auto");
    expect(screen.getByRole("tablist").className).toContain("[&::-webkit-scrollbar]:hidden");
  });

  it("keeps the Base UI API: selection, disabled, and keyboard focus ring", () => {
    renderTabs();
    expect(screen.getByRole("tab", { name: /Alpha/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Gamma" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("tab", { name: "Beta" }).className).toContain("focus-visible:ring-[3px]");
    expect(screen.getByText("Alpha panel")).toBeVisible();
  });

  it("supports vertical orientation", () => {
    renderTabs("vertical");
    expect(screen.getByRole("tablist")).toHaveAttribute("aria-orientation", "vertical");
    expect(screen.getByRole("tablist").className).toContain("group-data-[orientation=vertical]/tabs:flex-col");
  });
});

describe("TabBadge", () => {
  it("is a mono tabular-nums pill that brightens with its active parent trigger", () => {
    renderTabs();
    const badge = screen.getByText("7");
    expect(badge).toHaveAttribute("data-slot", "tab-badge");
    expect(badge).toHaveClass("rounded-full", "font-mono", "tabular-nums", "text-text-subtle");
    expect(badge).toHaveClass("group-data-active/tab:text-foreground", "group-data-active/tab:bg-surface-inset");
    expect(badge.closest("[role=tab]")).toHaveClass("group/tab");
  });

  it("merges a caller className", () => {
    render(<TabBadge className="ml-3">1</TabBadge>);
    expect(screen.getByText("1")).toHaveClass("ml-3");
  });
});

describe("DecisionEvidenceTabs", () => {
  it("shows count badges only when meaningful and keeps long labels unwrapped", () => {
    render(
      <DecisionEvidenceTabs
        contextContent="ctx"
        sourcesContent="src"
        evidenceCount={12}
        historyContent="hist"
        revisionCount={1}
      />
    );
    const sources = screen.getByRole("tab", { name: /Sources & Artifacts/ });
    expect(sources).toHaveClass("whitespace-nowrap", "shrink-0");
    expect(sources.querySelector("[data-slot=tab-badge]")).toHaveTextContent("12");
    // A single revision is not worth a badge.
    expect(screen.getByRole("tab", { name: "History" }).querySelector("[data-slot=tab-badge]")).toBeNull();
  });

  it("omits the badge for zero evidence and the History tab without history", () => {
    render(<DecisionEvidenceTabs contextContent="ctx" sourcesContent="src" evidenceCount={0} />);
    expect(screen.getByRole("tab", { name: "Sources & Artifacts" }).querySelector("[data-slot=tab-badge]")).toBeNull();
    expect(screen.queryByRole("tab", { name: /History/ })).toBeNull();
  });
});
