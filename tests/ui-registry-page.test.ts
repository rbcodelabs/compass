import { describe, expect, it, vi, afterEach } from "vitest";

const notFoundMock = vi.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});

vi.mock("next/navigation", () => ({
  notFound: () => notFoundMock(),
}));

vi.mock("@/components/ui-registry", () => ({
  UIRegistry: () => null,
}));

import UIRegistryPage, { dynamic } from "@/app/ui/page";

describe("app/ui/page", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    notFoundMock.mockClear();
  });

  it("forces dynamic rendering so COMPASS_UI_REGISTRY=1 works on prebuilt images", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("returns 404 in production when COMPASS_UI_REGISTRY is unset", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("COMPASS_ENV", "production");
    delete process.env.COMPASS_UI_REGISTRY;

    expect(() => UIRegistryPage()).toThrow("NEXT_NOT_FOUND");
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });

  it("renders UIRegistry in production when COMPASS_UI_REGISTRY=1", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("COMPASS_ENV", "production");
    vi.stubEnv("COMPASS_UI_REGISTRY", "1");

    expect(() => UIRegistryPage()).not.toThrow();
    expect(notFoundMock).not.toHaveBeenCalled();
  });
});
