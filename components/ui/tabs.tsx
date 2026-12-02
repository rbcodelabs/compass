"use client"

import type * as React from "react"
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs"

import { cn } from "@/lib/utils"

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: TabsPrimitive.Root.Props) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      orientation={orientation}
      data-orientation={orientation}
      className={cn(
        "group/tabs flex min-w-0 gap-2 data-[orientation=horizontal]:flex-col",
        className
      )}
      {...props}
    />
  )
}

/**
 * Segmented control: an inset track holding a raised chip for the active tab.
 *
 * The list scrolls horizontally (scrollbar hidden) when its triggers do not fit
 * the container, so call sites never need their own overflow wrapper. Triggers
 * never wrap or shrink for the same reason. `p-[3px]` on the track leaves room
 * for the active chip's border and shadow, which overflow clipping would
 * otherwise cut off.
 */
function TabsList({ className, ...props }: TabsPrimitive.List.Props) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        "group/tabs-list inline-flex w-fit max-w-full items-center gap-0.5 rounded-[10px] bg-surface-inset p-[3px] text-text-subtle [scrollbar-width:none] group-data-[orientation=horizontal]/tabs:overflow-x-auto group-data-[orientation=vertical]/tabs:h-fit group-data-[orientation=vertical]/tabs:flex-col [&::-webkit-scrollbar]:hidden",
        className
      )}
      {...props}
    />
  )
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "group/tab relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[7px] px-3 py-[5px] text-sm font-medium whitespace-nowrap text-text-subtle transition-colors group-data-[orientation=vertical]/tabs:w-full group-data-[orientation=vertical]/tabs:justify-start hover:bg-foreground/5 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-active:bg-surface-panel data-active:ring-1 data-active:ring-border-default data-active:text-foreground data-active:shadow-sm data-active:hover:bg-surface-panel dark:data-active:bg-foreground/10 dark:data-active:hover:bg-foreground/10 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

/**
 * Count pill for a `TabsTrigger` (e.g. "Sources & Artifacts 12"). Brightens when
 * its parent trigger is active. Inactive triggers sit on the inset track, so
 * the pill uses a faint foreground tint there; the inset fill only shows on the
 * raised active chip.
 */
function TabBadge({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="tab-badge"
      className={cn(
        "ml-1 rounded-full bg-foreground/[0.08] px-1.5 py-0.5 font-mono text-[11px] leading-none font-normal text-text-subtle tabular-nums group-data-active/tab:bg-surface-inset group-data-active/tab:text-foreground",
        className
      )}
      {...props}
    />
  )
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn("flex-1 text-sm outline-none", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent, TabBadge }
