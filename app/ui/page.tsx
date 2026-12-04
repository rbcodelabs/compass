import { compassEnv } from "@/lib/runtime-env";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { UIRegistry } from "@/components/ui-registry";

export const metadata: Metadata = {
  title: "UI Registry",
  robots: { index: false, follow: false },
};

// Evaluate COMPASS_UI_REGISTRY at request time so prebuilt production/self-host
// images do not bake a static 404 when the flag is unset at build time.
export const dynamic = "force-dynamic";

function registryEnabled() {
  return (
    process.env.NODE_ENV === "development" ||
    compassEnv() === "preview" ||
    process.env.COMPASS_UI_REGISTRY === "1"
  );
}

export default function UIRegistryPage() {
  if (!registryEnabled()) notFound();

  return <UIRegistry />;
}
