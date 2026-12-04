'use client';

/**
 * Starting an AI plan: the project, the requirements PDF, the team (with their skills, or a clear note when none are
 * listed; everyone but the manager is ticked to start with), the start date, the deadline and optional notes. The plan is generated in the background; the page then
 * opens the plan, which shows its progress.
 */
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { apiUpload, errorMessage, jsonFetcher } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import { AlertTriangle, Loader2, Sparkles } from 'lucide-react';

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_MB = 4;
const todayIso = () => new Date().toISOString().slice(0, 10);

export function NewPlanForm({ initialProjectId }: { initialProjectId?: string }) {
  const router = useRouter();
  const { data: projectsRes, isLoading: loadingProjects } = useSWR('/api/ai/planner/projects', jsonFetcher);
  const projects: any[] = projectsRes?.data || [];
  const [projectId, setProjectId] = useState(initialProjectId || '');
  const { data: teamRes, isLoading: loadingTeam, error: teamError } = useSWR(projectId ? `/api/ai/planner/team?project_id=${projectId}` : null, jsonFetcher);
  const team: any[] = teamRes?.data?.team || [];
  const [selected, setSelected] = useState<string[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [startDate, setStartDate] = useState(todayIso());
  const [deadline, setDeadline] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);

  // A newly chosen project: everyone on it selected, and its dates as the defaults
  useEffect(() => {
    if (!teamRes?.data) return;
    // Everyone on the team except the manager themselves (they can still tick their own name)
    const ids = (teamRes.data.team || []).map((m: any) => m.id);
    const others = ids.filter((id: string) => id !== teamRes.data.me);
    setSelected(others.length ? others : ids);
    const p = teamRes.data.project || {};
    const start = p.start_date && p.start_date.slice(0, 10) > todayIso() ? p.start_date.slice(0, 10) : todayIso();
    setStartDate(start);
    setDeadline(p.end_date && p.end_date.slice(0, 10) > start ? p.end_date.slice(0, 10) : '');
  }, [teamRes]);

  const chosen = team.filter((m) => selected.includes(m.id));
  const withSkills = chosen.filter((m) => (m.skills || []).length);
  const fileProblem = file && (!file.name.toLowerCase().endsWith('.pdf') ? 'Choose a PDF file' : file.size > MAX_MB * 1024 * 1024 ? `The PDF is larger than ${MAX_MB} MB` : null);
  const ready = !!projectId && !!file && !fileProblem && chosen.length > 0 && !!deadline && deadline > startDate;

  const submit = async () => {
    if (!file || !ready) return;
    setBusy(true);
    try {
      const res = await apiUpload('/api/ai/planner/plans', file, { project_id: projectId, team_ids: JSON.stringify(selected), start_date: startDate, deadline, notes });
      toast.success('Plan started. It takes a minute or two.');
      router.push(`/manager/ai-planner/${res.data.id}`);
    } catch (e) {
      toast.error(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><Sparkles className="h-5 w-5 text-blue-600" />New plan</CardTitle>
        <CardDescription>Upload the requirements, choose who works on it and the deadline. You review and edit everything before any task is created.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="planner-project">Project</Label>
            {loadingProjects ? <Skeleton className="h-9" /> : projects.length === 0 ? (
              <p className="text-sm text-gray-600">You can plan projects you manage. Create the project first, then come back.</p>
            ) : (
              <Select value={projectId} onValueChange={(v) => { setProjectId(v); setSelected([]); }}>
                <SelectTrigger id="planner-project"><SelectValue placeholder="Choose a project" /></SelectTrigger>
                <SelectContent>{projects.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
              </Select>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="planner-file">Requirements PDF (up to {MAX_MB} MB, 60 pages)</Label>
            <Input id="planner-file" type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] || null)} />
            {fileProblem && <p className="text-sm text-red-600">{fileProblem}</p>}
          </div>
        </div>

        {projectId && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <Label>Team</Label>
              {chosen.length > 0 && (
                <span className={cn('text-sm', withSkills.length < chosen.length ? 'text-amber-700' : 'text-gray-500')}>
                  {withSkills.length} of {chosen.length} selected {chosen.length === 1 ? 'person has' : 'people have'} skills listed
                </span>
              )}
            </div>
            {loadingTeam ? <Skeleton className="h-24" /> : teamError ? <p className="text-sm text-red-600">{errorMessage(teamError)}</p> : team.length === 0 ? (
              <p className="text-sm text-gray-600">Nobody on this project can be assigned by you. Add people to the project team first.</p>
            ) : (
              <ul className="divide-y rounded-md border" aria-label="Team">
                {team.map((m) => {
                  const on = selected.includes(m.id);
                  return (
                    <li key={m.id}>
                      <label className="flex cursor-pointer flex-wrap items-start gap-x-3 gap-y-1 p-3 hover:bg-gray-50">
                        <input type="checkbox" className="mt-1" checked={on} onChange={() => setSelected(on ? selected.filter((id) => id !== m.id) : [...selected, m.id])} aria-label={m.name} />
                        <span className="min-w-0 flex-1">
                          <span className="font-medium">{m.name}</span>
                          {(m.roles || []).length > 0 && <span className="ml-2 text-sm text-gray-500">{m.roles.join(', ')}</span>}
                          <span className="mt-1 flex flex-wrap gap-1">
                            {(m.skills || []).length ? m.skills.slice(0, 8).map((s: string) => <span key={s} className="rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-800">{s}</span>)
                              : <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">No skills listed</span>}
                          </span>
                        </span>
                        <span className="text-xs tabular-nums text-gray-500">{Math.round(m.open_hours)} h open · {Math.round(m.available_hours)} h/week</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
            {chosen.length > withSkills.length && (
              <p className="flex gap-1.5 text-sm text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                Suggestions for people without skills listed use their role and workload only. They can add skills on their Profile page.
              </p>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="planner-start">Start date</Label>
            <Input id="planner-start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="planner-deadline">Deadline</Label>
            <Input id="planner-deadline" type="date" value={deadline} min={startDate} onChange={(e) => setDeadline(e.target.value)} />
            {deadline && deadline <= startDate && <p className="text-sm text-red-600">The deadline must be after the start date</p>}
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="planner-notes">Notes for the AI (optional)</Label>
          <Textarea id="planner-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. Phase one only; the mobile app comes later." />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" onClick={submit} disabled={!ready || busy}>
            {busy ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" />Starting…</> : <><Sparkles className="mr-1 h-4 w-4" />Generate plan</>}
          </Button>
          <span className="text-sm text-gray-500">The document text goes to the AI; your team&apos;s names and workload do not.</span>
        </div>
      </CardContent>
    </Card>
  );
}
