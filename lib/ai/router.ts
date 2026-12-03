/**
 * Answers without AI first. Count and list questions ("overdue tasks", "due this week", "how many active projects",
 * "tasks assigned to Raja", "status of Website Redesign") map straight to a tool and are answered from the database
 * with no tokens. Anything that asks why, what to do, for a summary or comparison, or that refers back to earlier
 * messages ("it", "them") goes to the model, which has the conversation's entities.
 */
import type { TaskFilter } from '@/lib/ai/insights';

export type Route = {
  tool: 'tasks' | 'deadlines' | 'overview' | 'project_summary' | 'person_workload' | 'project_risks' | 'project_timeline' | 'recent_activity' | 'dependencies' | 'team_workload' | 'department_workload' | 'performance' | 'weekly_report' | 'compare_projects';
  args: Record<string, unknown>;
  /** A name to resolve with `find` before running the tool */
  target?: { name: string; kind: 'project' | 'person' | 'any' };
  /** Several project names to resolve (comparisons) */
  projects?: string[];
};

const AI_WORDS = /\b(why|who|should|recommend|suggest|advice|advise|summar\w*|explain|compare|comparison|focus|bottleneck\w*|attention|intervene|intervention|prioriti[sz]\w*|top priorities|improve|plan|forecast|predict|may miss|on track|biggest|most|least|report|overloaded|distribution|available for|employees?|team members?)\b/;
const PRONOUNS = /\b(it|its|them|they|those|these|this project|that project|this task|that task|him|her|their)\b/;

const TASK_FILTERS: Array<[RegExp, TaskFilter]> = [
  [/\b(overdue|late|past due|missed)\b/, 'overdue'],
  [/\bdue today\b|\btoday\b/, 'due_today'],
  [/\bthis week\b|\bnext 7 days\b|\bdue soon\b|\bnext week\b/, 'due_week'],
  [/\b(blocked|on hold|stuck)\b/, 'blocked'],
  [/\b(in progress|ongoing)\b/, 'in_progress'],
  [/\b(unassigned|not assigned|no assignee|without an? assignee|nobody|no one)\b/, 'unassigned'],
  [/\b(waiting for (approval|review)|awaiting|for approval|pending review|need\w* review|to review)\b/, 'awaiting_review'],
  [/\b(not (been )?updated|stale|inactive|no updates?)\b/, 'stale'],
  [/\b(highest priority|high priority|urgent|critical)\b/, 'high_priority'],
];

const TRAILING = /\s+(currently|right now|now|today|please|so far|at the moment|this week|project)$/;

function cleanName(raw: string): string {
  let s = raw.replace(/[?.!,]+$/g, '').trim().replace(/^(the|project)\s+/, '').trim();
  for (let i = 0; i < 3; i++) s = s.replace(TRAILING, '').trim();
  return s.replace(/^(the|project)\s+/, '').trim();
}

export function routeQuestion(message: string): Route | null {
  const q = message.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '').trim();
  if (!q || PRONOUNS.test(q)) return null;
  const team = teamRoute(q);
  if (team) return team;
  // "Compare Website Redesign and Internal Tools" (2 to 4 projects)
  const cmp = q.match(/^(?:please )?compare (?:the )?(?:projects? )?(.+)$/);
  if (cmp && !/\b(why|should|recommend)\b/.test(q)) {
    const parts = cmp[1].split(/\s*(?:,|\band\b|\bwith\b|\bvs\.?|\bversus\b|\bto\b)\s*/).map((x) => cleanName(x)).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 4) return { tool: 'compare_projects', args: {}, projects: parts };
  }
  // Weekly report, optionally for one project
  if (/\b(weekly (report|summary|update|review)|week in review|report for (this|the|last) week)\b/.test(q) && !/\b(why|should|recommend)\b/.test(q)) {
    const ref = q.match(/\b(?:for|on|of) (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/);
    const name = ref ? cleanName(ref[1]) : '';
    if (name && !/^(this|last|the|my team|the team|team|everyone|my projects|all projects)\b/.test(name)) return { tool: 'weekly_report', args: {}, target: { name, kind: 'project' } };
    return { tool: 'weekly_report', args: {} };
  }
  if (AI_WORDS.test(q)) return null;
  const mentionsTasks = /\btasks?\b|\bwork items?\b/.test(q);
  const mentionsProjects = /\bprojects?\b/.test(q);

  // "tasks assigned to Raja", "Raja's tasks", "tasks of Raja"
  const person = q.match(/\bassigned to ([a-z][\w .'-]{1,60})$/) || q.match(/^(?:what are |show (?:me )?)?([a-z][\w .'-]{1,40})'s tasks\b/) || q.match(/\btasks (?:of|for) ([a-z][\w .'-]{1,60})$/);

  if (mentionsTasks || (!mentionsProjects && TASK_FILTERS.some(([re]) => re.test(q)) && !/\bdeadlines?\b/.test(q))) {
    const filter = (TASK_FILTERS.find(([re]) => re.test(q))?.[1]) || (person ? 'open' : null);
    if (filter) {
      if (person) return { tool: 'tasks', args: { filter }, target: { name: cleanName(person[1]), kind: 'person' } };
      const scoped = q.match(/\b(?:in|on|for) (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/);
      if (scoped && !/^(today|this week|the next 7 days|next week|approval|review)$/.test(cleanName(scoped[1]))) {
        return { tool: 'tasks', args: { filter }, target: { name: cleanName(scoped[1]), kind: 'any' } };
      }
      return { tool: 'tasks', args: { filter } };
    }
  }

  // Deadlines and milestones in a period
  if (/\bdeadlines?\b|\bmilestones? (are |is )?(due|coming)\b|\bupcoming (milestones?|timeline)\b|\bscheduled to (finish|end)\b|\b(finish|end)(ing)? this month\b/.test(q)) {
    const n = q.match(/next (\d{1,2}) days/);
    const days = n ? Number(n[1]) : /\bmonth\b/.test(q) ? 30 : /\bnext week\b/.test(q) ? 14 : 7;
    const scoped = q.match(/\b(?:in|on|for) (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/);
    const name = scoped ? cleanName(scoped[1]) : '';
    if (name && !/^(this|next|the next|this month|next month|next week|this week|\d+ days)/.test(name)) {
      return { tool: 'deadlines', args: { days }, target: { name, kind: 'project' } };
    }
    return { tool: 'deadlines', args: { days } };
  }

  const named = (m: RegExpMatchArray | null) => (m ? cleanName(m[1]) : '');
  const projectRef = /\b(?:in|of|for|on) (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/;

  // Risks: one project, or every project in scope (rule-based, each flag with its reason)
  if (/\b(risks?|risky|at risk|delayed|behind schedule|behind)\b/.test(q)) {
    const one = q.match(/\b(?:risks?|risky) (?:of|in|for) (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/) || q.match(/^is (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60}) (?:at risk|risky|delayed|behind schedule|behind)$/);
    if (one) return { tool: 'project_risks', args: {}, target: { name: named(one), kind: 'project' } };
    if (mentionsProjects || /\bat risk\b/.test(q)) return { tool: 'project_risks', args: {} };
  }

  // What changed / recent activity
  if (/\b(what changed|what has changed|what happened|recent activity|activity|changes)\b/.test(q)) {
    const n = q.match(/last (\d{1,2}) days/);
    const days = n ? Number(n[1]) : /\b(today|yesterday)\b/.test(q) ? 1 : /\bmonth\b/.test(q) ? 30 : 7;
    const ref = q.replace(/\s+(in|during|over) the last \d{1,2} days$|\s+(this|last) (week|month)$|\s+today$|\s+yesterday$/, '').match(projectRef);
    const name = named(ref);
    if (name && !/^(the last|last|this|today|yesterday|\d)/.test(name)) return { tool: 'recent_activity', args: { days }, target: { name, kind: 'project' } };
    return { tool: 'recent_activity', args: { days } };
  }

  // What is blocking what
  if (/\b(blocking|blocked by|dependenc\w*|waiting on|depends on)\b/.test(q)) {
    const name = named(q.match(projectRef) || q.match(/\bblocking (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/));
    if (name && !/^(progress|project progress|tasks?|work|other tasks?|another task|each other)$/.test(name)) return { tool: 'dependencies', args: {}, target: { name, kind: 'project' } };
    return { tool: 'dependencies', args: {} };
  }

  // Counts and organisation overview
  if (/\bhow many\b.*\bprojects?\b|\b(overview|organi[sz]ation[- ]wide|company[- ]wide)\b|\bcompletion rate\b|\bactive projects\b/.test(q)
    || (mentionsProjects && /\b(overdue|late)\b/.test(q))) {
    return { tool: 'overview', args: {} };
  }

  // One person's workload
  const workload = q.match(/\b(?:workload|capacity|how busy is|load) (?:of |for )?([a-z][\w .'-]{1,60})$/) || q.match(/\b([a-z][\w .'-]{1,40})'s (?:current )?(?:workload|capacity)\b/);
  if (workload) return { tool: 'person_workload', args: {}, target: { name: cleanName(workload[1]), kind: 'person' } };

  // One project's timeline, milestones or expected completion
  const timeline = q.match(/\b(?:timeline|milestones|schedule|expected completion(?: date)?|completion date|next milestone) (?:of |for |in )?(?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/) || q.match(/^when (?:will|does) (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60}) (?:finish|end|be done|complete)$/);
  if (timeline) return { tool: 'project_timeline', args: {}, target: { name: cleanName(timeline[1]), kind: 'project' } };

  // One project's status or progress
  const status = q.match(/\b(?:status|progress|completion|how far along) (?:of |is |for |in )?(?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/) || q.match(/^how is (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60}) (?:doing|going)$/);
  if (status) return { tool: 'project_summary', args: {}, target: { name: cleanName(status[1]), kind: 'project' } };

  return null;
}

/** Team questions with a database answer: overloaded, capacity, workload distribution, by department, performance. */
function teamRoute(q: string): Route | null {
  if (/\b(why|should|recommend|suggest|explain|summar\w*|compare|what can|how can)\b/.test(q)) return null;
  const onProject = q.match(/\b(?:team members|people|employees|who is|who are|members) (?:are |is )?(?:working |assigned )?on (?:the )?(?:project )?([a-z0-9][\w &.'-]{1,60})$/);
  if (onProject) return { tool: 'team_workload', args: {}, target: { name: cleanName(onProject[1]), kind: 'project' } };
  if (/\b(teams?|departments?)\b.*\b(overloaded|workload|busiest|capacity)\b|\bworkload (by|per|across) (team|department)s?\b/.test(q)) return { tool: 'department_workload', args: {} };
  if (/\b(overloaded|over capacity|too much work|need\w* (help|assistance))\b/.test(q)) return { tool: 'team_workload', args: {} };
  if (/\b(available|capacity|free|room) for (a |another |more )?(new )?(task|work)\b|\bwho (is available|has capacity|has room|is free)\b|\bwho can take\b/.test(q)) return { tool: 'team_workload', args: { sort: 'capacity' } };
  if (/\bmost overdue\b|\boverdue (tasks|work) by person\b/.test(q)) return { tool: 'team_workload', args: { sort: 'overdue' } };
  if (/\bworkload (distribution|across)\b|\bteam'?s? workload\b|\bteam workload\b|\b(employees|people|team members) (with|have|has) (pending|open) tasks\b|\bpending tasks\b.*\b(employees|people|team)\b/.test(q)) return { tool: 'team_workload', args: {} };
  if (/\b(completed|finished|closed) the most\b|\btop performers?\b|\bperformance\b|\bon[- ]time (rate|completion)\b/.test(q)) {
    const n = q.match(/last (\d{1,3}) days/);
    const days = n ? Number(n[1]) : /\bthis week\b|\blast week\b/.test(q) ? 7 : /\bthis year\b/.test(q) ? 365 : 30;
    return { tool: 'performance', args: { days } };
  }
  return null;
}
