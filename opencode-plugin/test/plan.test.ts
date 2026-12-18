import { describe, expect, test } from "bun:test"
import plugin, {
  analyzePlan,
  applyPlanReplan,
  createPlanRun,
  createPlanTool,
  dispatchPlanWave,
  normalizePlan,
  PLAN_BUDGET_DEFAULTS,
  planDependsOn,
  recordPlanStep,
  type NormalizedPlan,
  type Plan,
  type PlanRun,
} from "../src/index"

const plan = (over: Partial<Plan> = {}): Plan => ({
  version: 1,
  id: "p1",
  goal: "ship it",
  budget: { max_steps: 10, max_parallel: 2, max_peers: 1, max_wall_ms: 60_000, max_replans: 1 },
  steps: [
    { id: "s1", intent: "map", acceptance: "call sites listed" },
    {
      id: "s2",
      intent: "edit",
      depends_on: ["s1"],
      files: { write: ["src/a.ts"] },
      acceptance: "compiles",
    },
    {
      id: "s3",
      intent: "verify",
      depends_on: ["s2"],
      verifier: { lane: "check", path: "src/a.ts" },
    },
  ],
  ...over,
})

function newRun(p: Plan = plan(), now = 1000): PlanRun {
  const created = createPlanRun(p, { now, runId: "run-1" })
  if (!created.run) throw new Error(JSON.stringify(created.issues))
  return created.run
}

function parse(res: { content: string }): any {
  return JSON.parse(res.content)
}

describe("normalizePlan", () => {
  test("infers modes and fills budget defaults", () => {
    const result = normalizePlan(plan({ budget: { max_parallel: 3 } }))
    expect(result.issues).toEqual([])
    expect(result.plan?.steps.map((s) => s.mode)).toEqual(["read_only", "mutate", "verify"])
    expect(result.plan?.steps[0].on_failure).toBe("replan")
    expect(result.plan?.budget).toEqual({ ...PLAN_BUDGET_DEFAULTS, max_parallel: 3 })
  })

  test("reports structural problems", () => {
    const result = normalizePlan({
      version: 2,
      id: "",
      goal: "",
      budget: { max_parallel: 0 },
      steps: [
        { id: "a", intent: "", mode: "mutate", depends_on: ["missing", "a"], acceptance: "x" },
        { id: "a", intent: "dup", mode: "verify" },
      ],
    })
    const codes = result.issues.map((i) => i.code)
    expect(codes).toContain("missing_plan_id")
    expect(codes).toContain("missing_goal")
    expect(codes).toContain("unsupported_version")
    expect(codes).toContain("invalid_budget")
    expect(codes).toContain("missing_intent")
    expect(codes).toContain("duplicate_step_id")
    expect(codes).toContain("self_dependency")
    expect(codes).toContain("unknown_dependency")
    expect(codes).toContain("mutate_without_write_set")
    expect(codes).toContain("verify_without_verifier")
    expect(codes).toContain("missing_acceptance")
    expect(result.plan).toBeUndefined()
  })

  test("rejects dependency cycles", () => {
    const result = normalizePlan(
      plan({
        steps: [
          { id: "a", intent: "a", depends_on: ["b"], acceptance: "x" },
          { id: "b", intent: "b", depends_on: ["a"], acceptance: "x" },
        ],
      }),
    )
    expect(result.issues.map((i) => i.code)).toContain("dependency_cycle")
  })

  test("requires overlapping writers to be ordered", () => {
    const conflicting = normalizePlan(
      plan({
        steps: [
          { id: "a", intent: "a", files: { write: ["src/x.ts"] }, acceptance: "x" },
          { id: "b", intent: "b", files: { write: ["src/x.ts"] }, acceptance: "x" },
        ],
      }),
    )
    expect(conflicting.issues.map((i) => i.code)).toContain("unordered_write_conflict")

    const ordered = normalizePlan(
      plan({
        steps: [
          { id: "a", intent: "a", files: { write: ["src/x.ts"] }, acceptance: "x" },
          { id: "b", intent: "b", depends_on: ["a"], files: { write: ["src/x.ts"] }, acceptance: "x" },
        ],
      }),
    )
    expect(ordered.issues).toEqual([])
  })

  test("rejects plans longer than the step budget", () => {
    const result = normalizePlan(plan({ budget: { max_steps: 2 } }))
    expect(result.issues.map((i) => i.code)).toContain("plan_exceeds_max_steps")
  })
})

describe("analyzePlan", () => {
  test("computes waves, parallelism, and the critical path", () => {
    const normalized = normalizePlan(plan()).plan as NormalizedPlan
    const analysis = analyzePlan(normalized)
    expect(analysis.waves).toEqual([["s1"], ["s2"], ["s3"]])
    expect(analysis.max_parallelism).toBe(1)
    expect(analysis.critical_path).toEqual(["s1", "s2", "s3"])
    expect(analysis.peer_steps).toEqual([])
  })

  test("caps parallel width and peer spawns per wave", () => {
    const normalized = normalizePlan(
      plan({
        budget: { max_parallel: 3, max_peers: 1 },
        steps: [
          { id: "a", intent: "a", acceptance: "x" },
          { id: "b", intent: "b", acceptance: "x" },
          { id: "c", intent: "c", acceptance: "x" },
          { id: "d", intent: "d", agent: "peer:reviewer", acceptance: "x" },
          { id: "e", intent: "e", agent: "peer:tester", acceptance: "x" },
        ],
      }),
    ).plan as NormalizedPlan
    const analysis = analyzePlan(normalized)
    expect(analysis.waves).toEqual([["a", "b", "c"], ["d"], ["e"]])
    expect(analysis.peer_steps).toEqual(["d", "e"])
  })

  test("serializes overlapping writers and reports the pair", () => {
    const raw: NormalizedPlan = {
      version: 1,
      id: "p",
      goal: "g",
      complexity: "multi_step",
      budget: { ...PLAN_BUDGET_DEFAULTS, max_parallel: 4 },
      steps: [
        { id: "w1", intent: "w", mode: "mutate", files: { write: ["src/x.ts"] } },
        { id: "w2", intent: "w", mode: "mutate", files: { write: ["src/x.ts"] } },
      ],
    }
    const analysis = analyzePlan(raw)
    expect(analysis.waves).toEqual([["w1"], ["w2"]])
    expect(analysis.serialized_write_pairs).toEqual([["w1", "w2"]])
  })

  test("planDependsOn follows transitive dependencies", () => {
    const steps = plan().steps
    expect(planDependsOn(steps, "s3", "s1")).toBe(true)
    expect(planDependsOn(steps, "s1", "s3")).toBe(false)
  })
})

describe("plan run lifecycle", () => {
  test("dispatches DAG waves and gates success on evidence and verifiers", () => {
    const run = newRun()
    expect(dispatchPlanWave(run, 1000).map((s) => s.id)).toEqual(["s1"])
    expect(run.steps.s1.status).toBe("running")

    const noEvidence = recordPlanStep(run, "s1", { status: "succeeded" }, 1100)
    expect(noEvidence.ok).toBe(false)
    expect(run.steps.s1.status).toBe("running")

    const first = recordPlanStep(run, "s1", { status: "succeeded", evidence: "callers listed" }, 1200)
    expect(first.ok).toBe(true)
    expect(first.wave.map((s) => s.id)).toEqual(["s2"])

    const second = recordPlanStep(run, "s2", { status: "succeeded", evidence: "compiled" }, 1300)
    expect(second.wave.map((s) => s.id)).toEqual(["s3"])

    const unverified = recordPlanStep(run, "s3", { status: "succeeded", evidence: "looks clean" }, 1400)
    expect(unverified.ok).toBe(false)

    const verified = recordPlanStep(
      run,
      "s3",
      { status: "succeeded", evidence: "check clean", verifiers_passed: true },
      1500,
    )
    expect(verified.ok).toBe(true)
    expect(run.status).toBe("succeeded")
    expect(run.steps.s3.verifiers_passed).toBe(true)
  })

  test("blocks on failure and resumes after a replan patch", () => {
    const run = newRun()
    dispatchPlanWave(run, 1000)
    const failed = recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1100)
    expect(failed.ok).toBe(true)
    expect(run.status).toBe("blocked")
    expect(run.reason).toContain("replan required")

    const replanned = applyPlanReplan(
      run,
      { add: [{ id: "s1b", intent: "retry map", acceptance: "listed" }] },
      "split the step",
      1200,
    )
    expect(replanned.ok).toBe(true)
    expect(replanned.wave.map((s) => s.id)).toEqual(["s1b"])
    expect(run.replans).toHaveLength(1)
    expect(run.status).toBe("running")
  })

  test("enforces the replan budget", () => {
    const run = newRun()
    dispatchPlanWave(run, 1000)
    recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1100)
    applyPlanReplan(run, { modify: [{ id: "s1", step: { ...plan().steps[0], tools: ["grep"] } }] }, "try again", 1200)
    recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E2" }] }, 1300)
    const second = applyPlanReplan(run, { add: [{ id: "s9", intent: "x", acceptance: "x" }] }, "again", 1400)
    expect(second.ok).toBe(false)
    expect(second.issues.map((i) => i.code)).toContain("replan_budget_exceeded")
    expect(run.status).toBe("failed")
  })

  test("protects succeeded steps from replan edits", () => {
    const run = newRun()
    dispatchPlanWave(run, 1000)
    recordPlanStep(run, "s1", { status: "succeeded", evidence: "done" }, 1100)
    recordPlanStep(run, "s2", { status: "failed", diagnostics: [{ code: "E1" }] }, 1200)
    expect(run.status).toBe("blocked")
    const blocked = applyPlanReplan(run, { remove: ["s1"] }, "cleanup", 1300)
    expect(blocked.ok).toBe(false)
    expect(blocked.issues.map((i) => i.code)).toContain("protected_step")
  })

  test("honors abort policy", () => {
    const run = newRun(
      plan({
        steps: [{ id: "s1", intent: "one shot", acceptance: "x", on_failure: "abort" }],
      }),
    )
    dispatchPlanWave(run, 1000)
    recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1100)
    expect(run.status).toBe("failed")
    expect(run.reason).toContain("abort policy")
  })

  test("retries up to the policy then blocks on no progress", () => {
    const run = newRun(
      plan({
        steps: [{ id: "s1", intent: "flaky", acceptance: "x", on_failure: "retry:2" }],
      }),
    )
    dispatchPlanWave(run, 1000)
    expect(recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1100).wave.map((s) => s.id)).toEqual(["s1"])
    expect(recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1200).wave.map((s) => s.id)).toEqual(["s1"])
    recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1300)
    expect(run.status).toBe("blocked")
    expect(run.reason).toContain("no progress")
  })

  test("aborts when the wall-clock budget is exceeded", () => {
    const run = newRun()
    dispatchPlanWave(run, 61_001)
    expect(run.status).toBe("aborted")
    expect(run.reason).toContain("wall-clock")
  })

  test("aborts when the step budget is exceeded", () => {
    const run = newRun(
      plan({
        budget: { max_steps: 1 },
        steps: [{ id: "s1", intent: "flaky", acceptance: "x", on_failure: "retry:2" }],
      }),
    )
    dispatchPlanWave(run, 1000)
    recordPlanStep(run, "s1", { status: "failed", diagnostics: [{ code: "E1" }] }, 1100)
    expect(run.status).toBe("aborted")
    expect(run.reason).toContain("step budget")
  })
})

describe("basalt_plan tool", () => {
  test("keeps one plan run per session and guards active plans", () => {
    const tool = createPlanTool()
    const created = parse(tool.execute({ action: "create", plan: plan() }, { sessionID: "ses_a" }))
    expect(created.ok).toBe(true)
    expect(created.wave.map((s: any) => s.id)).toEqual(["s1"])

    const other = parse(tool.execute({ action: "status" }, { sessionID: "ses_b" }))
    expect(other.ok).toBe(false)

    const again = parse(tool.execute({ action: "create", plan: plan({ id: "p2" }) }, { sessionID: "ses_a" }))
    expect(again.ok).toBe(false)
    expect(again.error).toContain("already active")

    const forced = parse(
      tool.execute({ action: "create", plan: plan({ id: "p2" }), force: true }, { sessionID: "ses_a" }),
    )
    expect(forced.ok).toBe(true)
    expect(forced.plan_id).toBe("p2")
  })

  test("drives the record → next-wave loop through the tool", () => {
    const tool = createPlanTool()
    tool.execute({ action: "create", plan: plan() }, { sessionID: "ses_a" })
    const recorded = parse(
      tool.execute(
        { action: "record", step_id: "s1", result: { status: "succeeded", evidence: "listed" } },
        { sessionID: "ses_a" },
      ),
    )
    expect(recorded.ok).toBe(true)
    expect(recorded.wave.map((s: any) => s.id)).toEqual(["s2"])
    expect(recorded.summary.succeeded).toBe(1)

    const status = parse(tool.execute({ action: "status", full: true }, { sessionID: "ses_a" }))
    expect(status.ok).toBe(true)
    expect(status.plan.id).toBe("p1")
    expect(status.steps.s2.status).toBe("running")
  })

  test("review returns the static analysis without creating a run", () => {
    const tool = createPlanTool()
    const reviewed = parse(tool.execute({ action: "review", plan: plan() }, { sessionID: "ses_r" }))
    expect(reviewed.ok).toBe(true)
    expect(reviewed.analysis.critical_path).toEqual(["s1", "s2", "s3"])
    expect(tool.runs.has("ses_r")).toBe(false)
  })

  test("rejects invalid plans with structured issues", () => {
    const tool = createPlanTool()
    const result = parse(
      tool.execute(
        { action: "create", plan: plan({ steps: [{ id: "a", intent: "a", depends_on: ["a"], acceptance: "" }] }) },
        { sessionID: "ses_a" },
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.map((i: any) => i.code)).toContain("self_dependency")
  })
})

describe("plugin registration", () => {
  test("registers basalt_plan by default and honors planTool: false", async () => {
    const setup = async (options: Record<string, unknown>) => {
      const added: any[] = []
      const mockCtx: any = {
        options,
        tool: {
          transform: async (cb: (editor: any) => void) => {
            cb({ add: (t: any) => added.push(t), remove: () => {} })
            return { dispose: async () => {} }
          },
        },
        session: { hook: async () => ({ dispose: async () => {} }) },
      }
      const cleanup = await plugin.setup(mockCtx)
      if (typeof cleanup === "function") await cleanup()
      return added
    }

    const added = await setup({})
    const planToolDef = added.find((t) => t.name === "basalt_plan")
    expect(planToolDef).toBeDefined()
    const out = await planToolDef.execute({ action: "review", plan: plan() }, { sessionID: "ses_x" })
    expect(parse(out).ok).toBe(true)

    const disabled = await setup({ planTool: false })
    expect(disabled.find((t) => t.name === "basalt_plan")).toBeUndefined()
  })
})
