export type MissionStatus = "queued" | "planning" | "running" | "completed" | "failed" | "cancelled";

export interface Mission {
  id: string;
  goal: string;
  status: MissionStatus;
  orchestrator: string;
  project_id: string | null;
  user_id?: string | null;
  created_at: string;
  updated_at: string;
  result?: string | null;
  error?: string | null;
}

export interface MissionStep {
  id: string;
  mission_id: string;
  step_index: number;
  agent: string;
  title: string;
  task: string;
  status: "queued" | "running" | "completed" | "failed";
  result?: string | null;
  created_at: string;
  updated_at: string;
}

const ALLOWED_AGENTS = new Set(["sirius", "ana", "nova", "creative"]);

export function normalizeAgent(agent: string): string {
  const value = String(agent || "sirius").toLowerCase();
  if (value === "builder") return "ana";
  if (value === "researcher") return "nova";
  if (value === "analyst" || value === "gateway") return "sirius";
  return ALLOWED_AGENTS.has(value) ? value : "sirius";
}

export interface PlannedStep { i: number; agent: string; title: string; task: string }

/** Writes a mission and its steps in one batch: all of it or none. It stays queued, because nothing in Nexus runs missions by itself. */
export async function createMission(
  db: D1Database,
  goal: string,
  projectId: string | null,
  userId: string,
  planned: PlannedStep[] = [],
): Promise<{ mission: Mission; steps: MissionStep[] }> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const steps = planned.map((p) => newStep(id, p.i, p.agent, p.title, p.task));
  await db.batch([
    db.prepare("INSERT INTO missions (id, goal, status, orchestrator, project_id, user_id, created_at, updated_at) VALUES (?, ?, 'queued', 'sirius', ?, ?, ?, ?)").bind(id, goal.trim(), projectId, userId, now, now),
    ...steps.map((s) => insertStep(db, s)),
  ]);
  return { mission: { id, goal: goal.trim(), status: "queued", orchestrator: "sirius", project_id: projectId, user_id: userId, created_at: now, updated_at: now }, steps };
}

function newStep(missionId: string, index: number, agent: string, title: string, task: string): MissionStep {
  const now = new Date().toISOString();
  return { id: crypto.randomUUID(), mission_id: missionId, step_index: index, agent: normalizeAgent(agent), title, task, status: "queued", created_at: now, updated_at: now };
}

function insertStep(db: D1Database, s: MissionStep): D1PreparedStatement {
  return db
    .prepare("INSERT INTO mission_steps (id, mission_id, step_index, agent, title, task, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)")
    .bind(s.id, s.mission_id, s.step_index, s.agent, s.title, s.task, s.created_at, s.updated_at);
}

export async function getMission(
  db: D1Database,
  id: string,
  userId?: string | null,
): Promise<{ mission: Mission | null; steps: MissionStep[] }> {
  const mission = userId
    ? await db.prepare("SELECT * FROM missions WHERE id = ? AND user_id = ?").bind(id, userId).first<Mission>()
    : await db.prepare("SELECT * FROM missions WHERE id = ?").bind(id).first<Mission>();
  if (!mission) return { mission: null, steps: [] };
  const steps = await db
    .prepare("SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY step_index ASC")
    .bind(id)
    .all<MissionStep>();
  return { mission, steps: steps.results };
}

export async function listMissions(db: D1Database, userId?: string | null): Promise<Mission[]> {
  if (userId) {
    const r = await db
      .prepare("SELECT * FROM missions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100")
      .bind(userId)
      .all<Mission>();
    return r.results;
  }
  const r = await db.prepare("SELECT * FROM missions ORDER BY updated_at DESC LIMIT 100").all<Mission>();
  return r.results;
}

/** Changes a mission's status. `result` and `error` keep their saved value when left undefined; null clears them. */
export async function setMissionStatus(db: D1Database, id: string, userId: string, status: MissionStatus, fields: { result?: string | null; error?: string | null } = {}): Promise<boolean> {
  const sent = (["result", "error"] as const).filter((f) => fields[f] !== undefined);
  const res = await db
    .prepare(`UPDATE missions SET status = ?, ${sent.map((f) => `${f} = ?, `).join("")}updated_at = ? WHERE id = ? AND user_id = ?`)
    .bind(status, ...sent.map((f) => fields[f] ?? null), new Date().toISOString(), id, userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** Adds a step. A mission that had already ended goes back to queued, and keeps its saved result. */
export async function addMissionStep(db: D1Database, missionId: string, index: number, agent: string, title: string, task: string): Promise<MissionStep> {
  const step = newStep(missionId, index, agent, title, task);
  await db.batch([
    insertStep(db, step),
    db.prepare("UPDATE missions SET status = CASE WHEN status IN ('completed', 'failed', 'cancelled') THEN 'queued' ELSE status END, updated_at = ? WHERE id = ?").bind(step.created_at, missionId),
  ]);
  return step;
}

/** Changes a step's status; `result` works as in setMissionStatus. */
export async function setStepStatus(db: D1Database, id: string, status: MissionStep["status"], result?: string | null): Promise<void> {
  await db
    .prepare(`UPDATE mission_steps SET status = ?, ${result !== undefined ? "result = ?, " : ""}updated_at = ? WHERE id = ?`)
    .bind(...[status, ...(result !== undefined ? [result] : []), new Date().toISOString(), id])
    .run();
}
