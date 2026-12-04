/**
 * Shared shapes of the AI Project Planner (no server imports, so matching and scheduling can be unit-tested).
 */

export const CATEGORIES = ['frontend', 'backend', 'database', 'api_integration', 'testing', 'design', 'devops', 'documentation', 'project_management', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

/** One team member as the planner sees them: from the database, never sent to the AI. */
export interface TeamMember {
  id: string;
  name: string;
  skills: string[];
  roles: string[];
  departments: string[];
  /** Open work already on their plate (in the planning manager's projects), in estimated hours. */
  open_hours: number;
  open_tasks: number;
  overdue: number;
  /** Hours available per week (user_availability; 40 when not set). */
  available_hours: number;
  availability_is_default: boolean;
  /** Tasks they completed in the last 90 days (a small sign of recent experience). */
  completed_90d: number;
}

/** A task as the AI drafted it (after checking). */
export interface DraftTask {
  key: string;
  module: string;
  title: string;
  description: string;
  category: Category;
  required_skills: string[];
  priority: Priority;
  estimated_hours: number;
  depends_on: string[];
  acceptance_criteria: string[];
  deliverable: string;
}

export type MatchKind = 'skills' | 'role' | 'workload' | 'none';

/** A task in the plan the manager reviews: the draft plus the suggested person and dates. */
export interface PlanTask extends DraftTask {
  assignee_ids: string[];
  suggested: { user_id: string | null; match: MatchKind; reason: string };
  start_date: string | null;
  due_date: string | null;
  /** Set once the task exists (approval); a resumed approval skips it. */
  created_task_id: string | null;
  /** Set just before the task is created: if the run stops right after, the next one finds the task instead of making a second. */
  creating?: { since: string; title: string };
}

export interface PlanWarning {
  code: 'skills_missing' | 'no_skill_match' | 'deadline_overrun' | 'tight_schedule' | 'cycles_removed' | 'unknown_dependencies' | 'tasks_capped' | 'overloaded' | 'unclear_requirements' | 'unassigned' | 'undated' | 'dependency_dates';
  level: 'warn' | 'info';
  message: string;
  task_keys?: string[];
  user_ids?: string[];
}
