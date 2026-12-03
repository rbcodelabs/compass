"use client"

import type { ReactNode } from "react"
import { TabBadge, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

export function DecisionEvidenceTabs({
  contextContent,
  sourcesContent,
  evidenceCount,
  historyContent,
  revisionCount,
}: {
  contextContent: ReactNode
  sourcesContent: ReactNode
  evidenceCount: number
  historyContent?: ReactNode
  revisionCount?: number
}) {
  return (
    <Tabs defaultValue="context" className="min-w-0 max-w-full gap-4">
      <TabsList>
        <TabsTrigger value="context">Context</TabsTrigger>
        <TabsTrigger value="sources">
          Sources &amp; Artifacts
          {evidenceCount > 0 && <TabBadge>{evidenceCount}</TabBadge>}
        </TabsTrigger>
        {historyContent && (
          <TabsTrigger value="history">
            History
            {typeof revisionCount === "number" && revisionCount > 1 && <TabBadge>{revisionCount}</TabBadge>}
          </TabsTrigger>
        )}
      </TabsList>

      <TabsContent value="context" className="min-w-0 rounded-xl border border-border-default bg-surface-panel p-4 sm:p-5">
        <h2 className="sr-only">Context</h2>
        {contextContent}
      </TabsContent>

      <TabsContent value="sources" className="min-w-0 rounded-xl border border-border-default bg-surface-panel p-4 sm:p-5">
        {sourcesContent}
      </TabsContent>

      {historyContent && (
        <TabsContent value="history" className="min-w-0 space-y-3">
          {historyContent}
        </TabsContent>
      )}
    </Tabs>
  )
}
