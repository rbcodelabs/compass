import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import type { AppPrismaClient, AppTransactionClient } from "@/lib/db"
import { getActiveSchema } from "@/lib/schema"
import { withConflictRetry } from "@/lib/transaction-conflict"

const IN_FLIGHT = ["QUEUED", "RUNNING"]
const RETRY_MS = 60_000
/** Maximum time a LAUNCHING fence can sit without settlement before the sweeper expires it. */
export const LAUNCH_FENCE_TTL_MS = 15 * 60_000
/** Maximum failed stop/quiescence attempts before the sweeper expires a stuck stop fence. */
export const MAX_STOP_RETRY_ATTEMPTS = 5

type StopPhaseBase = "RESERVED" | "RETRY" | "DISPATCHED" | "CONFIRMED"

function parseStopPhase(phase: string): { base: StopPhaseBase | null; attempts: number } {
  if (phase === "RESERVED" || phase === "CONFIRMED") return { base: phase, attempts: 0 }
  if (phase === "RETRY") return { base: "RETRY", attempts: 1 }
  if (phase === "DISPATCHED") return { base: "DISPATCHED", attempts: 0 }
  const match = /^(RETRY|DISPATCHED):(\d+)$/.exec(phase)
  if (!match) return { base: null, attempts: 0 }
  return { base: match[1] as "RETRY" | "DISPATCHED", attempts: Number(match[2]) }
}

function logExpiredFence(details: {
  conversationId: string
  runId: string
  sandboxName: string
  phase: string
  reason: string
  attempts?: number
  providerSessionId?: string | null
  retryAt?: Date | null
  runStatus?: string
  runFinishedAt?: Date | null
  error?: string
}) {
  console.warn("[agent-sandbox-fence] expired stale sandbox fence", {
    conversationId: details.conversationId,
    runId: details.runId,
    sandboxName: details.sandboxName,
    phase: details.phase,
    reason: details.reason,
    ...(details.attempts !== undefined ? { attempts: details.attempts } : {}),
    ...(details.providerSessionId ? { providerSessionId: details.providerSessionId } : {}),
    ...(details.retryAt ? { retryAt: details.retryAt.toISOString() } : {}),
    ...(details.runStatus ? { runStatus: details.runStatus } : {}),
    ...(details.runFinishedAt ? { runFinishedAt: details.runFinishedAt.toISOString() } : {}),
    ...(details.error ? { error: details.error } : {}),
  })
}

type Candidate = {
  id: string
  conversationId: string
  sandboxName: string
  createdAt: Date | null
}

function schemaTable(name: "agent_runs" | "agent_sandbox_operations" | "agent_sandbox_generations" | "agent_conversations") {
  const schema = getActiveSchema().replaceAll('"', '""')
  return Prisma.raw(`"${schema}"."${name}"`)
}

/** All run starters and persistent sandbox operations write this row before reading their predicates. */
export async function lockSandboxConversation(tx: AppTransactionClient, conversationId: string) {
  const count = await tx.$executeRaw`
    UPDATE ${schemaTable("agent_conversations")}
    SET sandbox_coordination_token = ${randomUUID()}::uuid
    WHERE id = ${conversationId}::uuid
  `
  return count === 1
}

export async function reservePersistentSandboxLaunch(
  prisma: AppPrismaClient,
  conversationId: string,
  runId: string,
  sandboxName: string,
  now = new Date(),
): Promise<string | null> {
  const token = randomUUID()
  return withConflictRetry(() => prisma.$transaction(async (tx) => {
    if (!(await lockSandboxConversation(tx, conversationId))) return null
    if (await tx.agentSandboxOperation.findUnique({ where: { conversationId } })) return null
    const run = await tx.agentRun.findFirst({ where: { id: runId, conversationId, status: "QUEUED" }, select: { id: true } })
    if (!run) return null
    await tx.agentSandboxOperation.create({
      data: { conversationId, runId, sandboxName, token, phase: "LAUNCH_PREPARED", retryAt: new Date(now.getTime() + RETRY_MS) },
    })
    return token
  }))
}

/** Bind the sandbox name and durable generation before the caller can contact the provider. */
export async function dispatchPersistentSandboxLaunch(
  prisma: AppPrismaClient,
  conversationId: string,
  runId: string,
  sandboxName: string,
  token: string,
  now?: Date,
) {
  return withConflictRetry(() => prisma.$transaction(async (tx) => {
    if (!(await lockSandboxConversation(tx, conversationId))) return false
    const operation = await tx.agentSandboxOperation.findUnique({ where: { conversationId } })
    if (operation?.token !== token || operation.phase !== "LAUNCH_PREPARED") return false
    const named = await tx.agentRun.updateMany({
      where: { id: runId, conversationId, status: "QUEUED" },
      data: { sandboxName },
    })
    if (named.count !== 1) return false
    const baseTime = now ?? (operation.retryAt ? new Date(operation.retryAt.getTime() - RETRY_MS) : new Date())
    const changed = await tx.agentSandboxOperation.updateMany({
      where: { conversationId, token, phase: "LAUNCH_PREPARED" },
      data: { phase: "LAUNCHING", retryAt: new Date(baseTime.getTime() + LAUNCH_FENCE_TTL_MS) },
    })
    if (changed.count !== 1) throw new Error("Persistent launch reservation changed concurrently")
    await tx.agentSandboxGeneration.upsert({
      where: { sandboxName },
      create: { sandboxName, conversationId, runId },
      update: { runId },
    })
    return true
  }))
}

/** Release only when provider calls have settled or when none could have been issued. */
export async function releasePersistentSandboxLaunch(prisma: AppPrismaClient, conversationId: string, token: string) {
  await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
    where: { conversationId, token, phase: { in: ["LAUNCH_PREPARED", "LAUNCHING"] } },
    data: { phase: "LAUNCH_SETTLED", retryAt: null },
  }))
  await withConflictRetry(() => prisma.agentSandboxOperation.deleteMany({ where: { conversationId, token, phase: "LAUNCH_SETTLED" } }))
}

/**
 * Retire pre-dispatch reservations, completed launches, and stale LAUNCHING fences left behind by a
 * failed start or dead process.
 */
export async function recoverPersistentSandboxLaunches(prisma: AppPrismaClient, now: Date, limit: number) {
  const rows = await prisma.agentSandboxOperation.findMany({
    where: { phase: { in: ["LAUNCH_SETTLED", "LAUNCH_PREPARED", "LAUNCHING"] } },
    take: limit,
    orderBy: { conversationId: "asc" },
    select: { conversationId: true, runId: true, sandboxName: true, token: true, phase: true, retryAt: true },
  })
  for (const row of rows) {
    if (row.phase === "LAUNCH_SETTLED") {
      await withConflictRetry(() => prisma.agentSandboxOperation.deleteMany({
        where: { conversationId: row.conversationId, token: row.token, phase: "LAUNCH_SETTLED" },
      }))
      continue
    }
    if (row.phase === "LAUNCH_PREPARED") {
      if (!row.retryAt || row.retryAt > now) continue
      const deleted = await withConflictRetry(() => prisma.agentSandboxOperation.deleteMany({
        where: { conversationId: row.conversationId, token: row.token, phase: "LAUNCH_PREPARED", retryAt: { lte: now } },
      }))
      if (deleted.count === 1) {
        logExpiredFence({
          conversationId: row.conversationId,
          runId: row.runId,
          sandboxName: row.sandboxName,
          phase: row.phase,
          reason: "launch-reservation-expired",
          retryAt: row.retryAt,
        })
      }
      continue
    }
    if (row.phase === "LAUNCHING") {
      if (row.retryAt && row.retryAt <= now) {
        const deleted = await withConflictRetry(() => prisma.agentSandboxOperation.deleteMany({
          where: { conversationId: row.conversationId, token: row.token, phase: "LAUNCHING", retryAt: { lte: now } },
        }))
        if (deleted.count === 1) {
          logExpiredFence({
            conversationId: row.conversationId,
            runId: row.runId,
            sandboxName: row.sandboxName,
            phase: row.phase,
            reason: "launch-ttl-expired",
            retryAt: row.retryAt,
          })
        }
        continue
      }
      const run = await prisma.agentRun.findUnique({
        where: { id: row.runId },
        select: { status: true, finishedAt: true },
      })
      if (run && !IN_FLIGHT.includes(run.status) && run.finishedAt && run.finishedAt.getTime() + RETRY_MS <= now.getTime()) {
        const deleted = await withConflictRetry(() => prisma.agentSandboxOperation.deleteMany({
          where: { conversationId: row.conversationId, token: row.token, phase: "LAUNCHING" },
        }))
        if (deleted.count === 1) {
          logExpiredFence({
            conversationId: row.conversationId,
            runId: row.runId,
            sandboxName: row.sandboxName,
            phase: row.phase,
            reason: "owning-run-terminal",
            runStatus: run.status,
            runFinishedAt: run.finishedAt,
          })
        }
        continue
      }
      if (!row.retryAt) {
        // Legacy LAUNCHING row with no expiry: stamp a bounded TTL so it cannot fence forever.
        await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
          where: { conversationId: row.conversationId, token: row.token, phase: "LAUNCHING", retryAt: null },
          data: { retryAt: new Date(now.getTime() + LAUNCH_FENCE_TTL_MS) },
        }))
      }
    }
  }
}

/**
 * Fresh work has its own bounded page, so even a full page of retrying failures
 * cannot starve it at the cron cadence. A retry page also runs during busy ticks.
 */
export async function findPersistentSandboxStopCandidates(
  prisma: AppPrismaClient,
  { now, idleBefore, limit, prefix }: { now: Date; idleBefore: Date; limit: number; prefix: string },
) {
  const runs = schemaTable("agent_runs")
  const operations = schemaTable("agent_sandbox_operations")
  const generations = schemaTable("agent_sandbox_generations")
  return prisma.$queryRaw<Candidate[]>`
    (SELECT r.id, r.conversation_id AS "conversationId", r.sandbox_name AS "sandboxName", r.created_at AS "createdAt"
     FROM ${runs} r
     LEFT JOIN ${generations} gen ON gen.sandbox_name = r.sandbox_name
     WHERE r.sandbox_name LIKE ${prefix + "%"}
       AND r.sandbox_stopped_at IS NULL
       AND r.finished_at IS NOT NULL
       AND (r.status IN ('FAILED', 'INTERRUPTED', 'CANCELED')
         OR (r.status = 'SUCCEEDED' AND r.finished_at <= ${idleBefore}))
       AND NOT EXISTS (
         SELECT 1 FROM ${operations} op WHERE op.conversation_id = r.conversation_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM ${runs} active
         WHERE active.conversation_id = r.conversation_id AND active.status IN ('QUEUED', 'RUNNING')
       )
       AND (gen.run_id = r.id OR (gen.run_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM ${runs} newer
         WHERE newer.conversation_id = r.conversation_id AND newer.sandbox_name = r.sandbox_name
           AND (newer.created_at, newer.id) > (r.created_at, r.id)
       )))
     ORDER BY r.finished_at, r.id LIMIT ${limit})
    UNION ALL
    (SELECT op.run_id, op.conversation_id, op.sandbox_name, r.created_at
     FROM ${operations} op
     JOIN ${schemaTable("agent_conversations")} c ON c.id = op.conversation_id
     LEFT JOIN ${runs} r ON r.id = op.run_id
     WHERE op.sandbox_name LIKE ${prefix + "%"}
       AND (op.phase IN ('RESERVED', 'RETRY', 'DISPATCHED', 'CONFIRMED')
         OR op.phase LIKE 'RETRY:%'
         OR op.phase LIKE 'DISPATCHED:%')
       AND op.retry_at <= ${now}
     ORDER BY op.retry_at, op.conversation_id LIMIT ${Math.min(limit, 5)})
  `
}

export type PreparedPersistentSandboxStop = { sessionId: string; stop: () => Promise<void> }
/** Preparation only reads the provider. null means the sandbox has already stopped or never existed. */
export type PreparePersistentSandboxStop = (name: string) => Promise<PreparedPersistentSandboxStop | null>

export async function stopPersistentSandbox(
  prisma: AppPrismaClient,
  candidate: Candidate,
  now: Date,
  prepare: PreparePersistentSandboxStop,
  isQuiescent: (name: string, sessionId: string) => Promise<boolean>,
): Promise<boolean> {
  const { conversationId, id: runId, sandboxName, createdAt } = candidate
  const token = randomUUID()
  const retryAt = new Date(now.getTime() + RETRY_MS)
  let priorRetryAttempts = 0
  const owner = await withConflictRetry(() => prisma.$transaction(async (tx) => {
    if (!(await lockSandboxConversation(tx, conversationId))) return null
    const operation = await tx.agentSandboxOperation.findUnique({ where: { conversationId } })
    if (operation && operation.sandboxName !== sandboxName) return null
    const parsed = operation ? parseStopPhase(operation.phase) : null
    if (operation?.runId === runId && (parsed?.base === "CONFIRMED" || parsed?.base === "DISPATCHED") &&
      operation.retryAt && operation.retryAt <= now) return operation
    if (operation && (operation.runId !== runId || !["RESERVED", "RETRY"].includes(parsed?.base ?? "") ||
      !operation.retryAt || operation.retryAt > now)) return null
    const current = await tx.agentRun.findUnique({ where: { id: runId }, select: { sandboxStoppedAt: true } })
    if (!current && operation) {
      // The owning run was removed before any provider mutation was dispatched.
      // Compare phase and token so an older preparer cannot dispatch after release.
      await tx.agentSandboxOperation.deleteMany({
        where: { conversationId, token: operation.token, phase: operation.phase },
      })
      return null
    }
    if (!current || current.sandboxStoppedAt || !createdAt) return null
    const generation = await tx.agentSandboxGeneration.findUnique({ where: { sandboxName }, select: { runId: true } })
    if (generation && generation.runId !== runId) return null
    const newerOrActive = await tx.agentRun.findFirst({
      where: {
        conversationId,
        id: { not: runId },
        OR: [
          { status: { in: IN_FLIGHT } },
          ...(!generation ? [
            { sandboxName, createdAt: { gt: createdAt } },
            { sandboxName, createdAt, id: { gt: runId } },
          ] : []),
        ],
      },
      select: { id: true },
    })
    if (newerOrActive) return null
    priorRetryAttempts = parsed?.base === "RETRY" ? parsed.attempts : 0
    const data = { runId, sandboxName, token, phase: "RESERVED", retryAt }
    return operation
      ? tx.agentSandboxOperation.update({ where: { conversationId }, data })
      : tx.agentSandboxOperation.create({ data: { conversationId, ...data } })
  }))
  if (!owner) return false

  const claim = { conversationId, token: owner.token }
  const ownerParsed = parseStopPhase(owner.phase)
  let currentPhase = owner.phase

  const expireStuckStopFence = async (phase: string, reason: string, attempts: number, error?: unknown) => {
    const expired = await withConflictRetry(() => prisma.$transaction(async (tx) => {
      const released = await tx.agentSandboxOperation.deleteMany({ where: { ...claim, phase } })
      if (released.count !== 1) return false
      await tx.agentRun.updateMany({
        where: { id: runId, conversationId, sandboxName, sandboxStoppedAt: null },
        data: { sandboxStoppedAt: now, updatedAt: now },
      })
      return true
    }))
    if (expired) {
      logExpiredFence({
        conversationId,
        runId,
        sandboxName,
        phase,
        reason,
        attempts,
        providerSessionId: owner.providerSessionId,
        ...(error !== undefined ? { error: error instanceof Error ? error.message : String(error) } : {}),
      })
    }
    return expired
  }

  if (ownerParsed.base === "DISPATCHED") {
    // Reconcile the recorded immutable session. Never issue a fresh named stop
    // to recover a request that may already have taken effect.
    const nextAttempts = ownerParsed.attempts + 1
    const nextPhase = `DISPATCHED:${nextAttempts}`
    const polled = await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
      where: { ...claim, phase: owner.phase, retryAt: owner.retryAt },
      data: { phase: nextPhase, retryAt },
    }))
    if (polled.count !== 1) return false
    currentPhase = nextPhase
    let quiescent = false
    try {
      quiescent = Boolean(owner.providerSessionId && (await isQuiescent(sandboxName, owner.providerSessionId)))
    } catch (error) {
      if (nextAttempts >= MAX_STOP_RETRY_ATTEMPTS) {
        await expireStuckStopFence(currentPhase, "stop-quiescence-exhausted", nextAttempts, error)
      }
      throw error
    }
    if (!quiescent) {
      if (nextAttempts >= MAX_STOP_RETRY_ATTEMPTS) {
        await expireStuckStopFence(currentPhase, "stop-quiescence-exhausted", nextAttempts)
      }
      return false
    }
  } else if (ownerParsed.base === "RESERVED") {
    let prepared: Awaited<ReturnType<PreparePersistentSandboxStop>>
    try {
      prepared = await prepare(sandboxName)
    } catch (error) {
      const nextAttempts = priorRetryAttempts + 1
      if (nextAttempts >= MAX_STOP_RETRY_ATTEMPTS) {
        await expireStuckStopFence("RESERVED", "stop-prepare-exhausted", nextAttempts, error)
      } else {
        await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
          where: { ...claim, phase: "RESERVED" },
          data: { phase: `RETRY:${nextAttempts}`, retryAt },
        }))
      }
      throw error
    }
    const { count } = await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
      where: { ...claim, phase: "RESERVED" },
      data: prepared
        ? { phase: "DISPATCHED", providerSessionId: prepared.sessionId, retryAt }
        : { phase: "CONFIRMED", retryAt: now },
    }))
    if (count !== 1) return false
    currentPhase = prepared ? "DISPATCHED" : "CONFIRMED"
    if (prepared) await prepared.stop()
  }
  if (currentPhase !== "CONFIRMED") {
    await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
      where: { ...claim, phase: currentPhase },
      data: { phase: "CONFIRMED", retryAt: now },
    }))
  }

  try {
    return await withConflictRetry(() => prisma.$transaction(async (tx) => {
      const released = await tx.agentSandboxOperation.deleteMany({ where: { ...claim, phase: "CONFIRMED" } })
      if (released.count !== 1) return false
      await tx.agentRun.updateMany({
        where: { id: runId, conversationId, sandboxName, sandboxStoppedAt: null },
        data: { sandboxStoppedAt: now, updatedAt: now },
      })
      return true
    }))
  } catch (error) {
    await withConflictRetry(() => prisma.agentSandboxOperation.updateMany({
      where: { ...claim, phase: "CONFIRMED" },
      data: { retryAt },
    }))
    throw error
  }
}

export const PERSISTENT_SANDBOX_LOOKUP_FAILED = "PersistentSandboxLookupFailed"
