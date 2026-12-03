'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Bot, History, Maximize2, Minimize2, Plus, RotateCcw, Send, Trash2, X } from 'lucide-react';
import { useAuth } from '@/lib/hooks/useAuth';
import { profilePermissions, isSuperadminProfile } from '@/lib/portal';
import type { AiAnswer, Block } from '@/lib/ai/types';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Who sees the assistant: the manager portal's rule (the API checks it again on every question)
const MANAGER_PERMISSIONS = ['manage_projects', 'manage_all_projects', 'approve_timesheets', 'view_all_projects'];

const SUGGESTIONS = {
  superadmin: ['Give me an organisation-wide overview', 'Which projects are at risk?', 'What tasks are overdue?', 'Show deadlines for the next 7 days', 'Which tasks are unassigned?'],
  manager: ['Give me an overview of my projects', 'What tasks are overdue?', 'What tasks are due this week?', 'Which tasks are waiting for review?', 'What should my team focus on today?'],
};

type Msg = { role: 'user'; text: string } | { role: 'assistant'; answer: AiAnswer } | { role: 'saved'; text: string } | { role: 'error'; text: string; retry: string };
type Conversation = { id: string; title: string; updated_at: string };

function Blocks({ blocks }: { blocks: Block[] }) {
  return (
    <div className="space-y-2">
      {blocks.map((b, i) => {
        if (b.type === 'stats') return (
          <dl key={i} className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
            {b.items.map((it) => (<div key={it.label} className="contents"><dt className="text-gray-500">{it.label}</dt><dd className="text-gray-900">{it.value}</dd></div>))}
          </dl>
        );
        if (b.type === 'list') return <ul key={i} className="list-disc pl-5 text-sm">{b.items.map((t, j) => <li key={j}>{t}</li>)}</ul>;
        return (
          <div key={i} className="overflow-x-auto rounded border">
            <table className="w-full text-xs">
              <thead className="bg-gray-50"><tr>{b.columns.map((c) => <th key={c} className="px-2 py-1.5 text-left font-medium text-gray-600 whitespace-nowrap">{c}</th>)}</tr></thead>
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r} className="border-t">
                    {row.map((cell, c) => (
                      <td key={c} className="px-2 py-1.5 align-top">
                        {cell.href && cell.href.startsWith('/') ? <Link href={cell.href} className="text-primary hover:underline">{cell.text}</Link> : cell.text}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-semibold text-gray-500">{label}</div>
      {children}
    </div>
  );
}

function AnswerView({ a }: { a: AiAnswer }) {
  return (
    <div className="space-y-3" data-testid="ai-answer">
      <div className="text-sm font-semibold text-gray-900">{a.title}</div>
      {a.facts.length > 0 && <Section label="From the database"><Blocks blocks={a.facts} /></Section>}
      {a.calculated.length > 0 && <Section label="Calculated"><ul className="list-disc pl-5 text-sm">{a.calculated.map((t, i) => <li key={i}>{t}</li>)}</ul></Section>}
      {a.analysis.length > 0 && <Section label="Analysis (AI)"><ul className="list-disc pl-5 text-sm">{a.analysis.map((t, i) => <li key={i}>{t}</li>)}</ul></Section>}
      {a.recommendations.length > 0 && <Section label="Recommendations (AI)"><ul className="list-disc pl-5 text-sm">{a.recommendations.map((t, i) => <li key={i}>{t}</li>)}</ul></Section>}
      {a.notice && <p className="rounded bg-gray-50 px-2 py-1.5 text-xs text-gray-600">{a.notice}</p>}
    </div>
  );
}

export function AssistantPanel() {
  const { userProfile } = useAuth();
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const [history, setHistory] = useState<Conversation[] | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages, busy]);

  const perms = profilePermissions(userProfile as any);
  const superadmin = isSuperadminProfile(userProfile as any);
  const allowed = !!userProfile && !(userProfile as any).is_client && (superadmin || MANAGER_PERMISSIONS.some((p) => perms.has(p)));
  if (!allowed) return null;

  const ask = async (question: string) => {
    const q = question.trim();
    if (!q || busy) return;
    setText('');
    setMessages((m) => [...m.filter((x) => x.role !== 'error'), { role: 'user', text: q }]);
    setBusy(true);
    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, message: q }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || (res.status >= 500 ? 'The server is not responding. Try again in a moment.' : 'Something went wrong'));
      setConversationId(body.data.conversationId);
      setMessages((m) => [...m, { role: 'assistant', answer: body.data.answer }]);
    } catch (e) {
      setMessages((m) => [...m, { role: 'error', text: (e as Error).message, retry: q }]);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => { setMessages([]); setConversationId(null); setView('chat'); };

  // Past conversations: open one to read it (answers are kept as short summaries) and carry on, or delete it
  const showHistory = async () => {
    setView('history'); setHistory(null);
    try {
      const res = await fetch('/api/ai/conversations');
      const body = await res.json();
      setHistory(res.ok ? body.data || [] : []);
    } catch { setHistory([]); }
  };
  const openConversation = async (id: string) => {
    try {
      const res = await fetch(`/api/ai/conversations/${id}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error || 'Could not open the conversation');
      setMessages((body.data.messages || []).map((m: any) => (m.role === 'user' ? { role: 'user', text: m.content } : { role: 'saved', text: m.content })));
      setConversationId(id); setView('chat');
    } catch (e) {
      setMessages([{ role: 'error', text: (e as Error).message, retry: '' }]); setView('chat');
    }
  };
  const deleteConversation = async (id: string) => {
    await fetch(`/api/ai/conversations/${id}`, { method: 'DELETE' }).catch(() => null);
    if (id === conversationId) reset();
    setHistory((h) => (h || []).filter((c) => c.id !== id));
  };
  const suggestions = superadmin ? SUGGESTIONS.superadmin : SUGGESTIONS.manager;

  return (
    <>
      {!open && (
        <button
          type="button" onClick={() => setOpen(true)} aria-label="Open the project assistant" data-testid="ai-open"
          className="fixed bottom-[max(1.5rem,env(safe-area-inset-bottom))] right-6 z-40 flex h-12 w-12 items-center justify-center rounded-full bg-primary text-white shadow-lg hover:opacity-90"
        >
          <Bot className="h-6 w-6" />
        </button>
      )}
      {open && (
        <div
          role="dialog" aria-label="Project assistant" data-testid="ai-panel"
          className={`fixed z-50 flex flex-col overflow-hidden rounded-lg border bg-white shadow-2xl ${wide
            ? 'inset-2 sm:inset-6'
            : 'inset-x-2 bottom-2 top-16 sm:inset-auto sm:bottom-6 sm:right-6 sm:h-[620px] sm:max-h-[calc(100dvh-6rem)] sm:w-[420px]'}`}
        >
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <Bot className="h-5 w-5 text-primary" />
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold">Project assistant</div>
              <div className="text-[11px] text-gray-500">Read-only. Answers only from projects you can see.</div>
            </div>
            <button type="button" onClick={showHistory} className="rounded p-1.5 hover:bg-gray-100" aria-label="Conversation history" title="History" data-testid="ai-history"><History className="h-4 w-4" /></button>
            <button type="button" onClick={reset} className="rounded p-1.5 hover:bg-gray-100" aria-label="New conversation" title="New conversation"><Plus className="h-4 w-4" /></button>
            <button type="button" onClick={() => setWide((w) => !w)} className="hidden rounded p-1.5 hover:bg-gray-100 sm:block" aria-label={wide ? 'Smaller' : 'Larger'}>{wide ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}</button>
            <button type="button" onClick={() => setOpen(false)} className="rounded p-1.5 hover:bg-gray-100" aria-label="Close"><X className="h-4 w-4" /></button>
          </div>

          {view === 'history' ? (
            <div className="flex-1 overflow-y-auto p-3" data-testid="ai-history-list">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-sm font-semibold">Your conversations</div>
                <button type="button" onClick={() => setView('chat')} className="text-xs text-primary hover:underline">Back to chat</button>
              </div>
              {history === null && <p className="text-sm text-gray-500">Loading…</p>}
              {history?.length === 0 && <p className="text-sm text-gray-500">No conversations yet. They are kept for 90 days.</p>}
              <ul className="space-y-1">
                {(history || []).map((c) => (
                  <li key={c.id} className="flex items-center gap-2 rounded border px-2 py-1.5 hover:bg-gray-50">
                    <button type="button" onClick={() => openConversation(c.id)} className="min-w-0 flex-1 text-left">
                      <div className="truncate text-sm">{c.title}</div>
                      <div className="text-[11px] text-gray-500">{new Date(c.updated_at).toLocaleString()}</div>
                    </button>
                    <button type="button" onClick={() => deleteConversation(c.id)} className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-red-600" aria-label={`Delete ${c.title}`}><Trash2 className="h-4 w-4" /></button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
          <div className="flex-1 space-y-3 overflow-y-auto p-3">
            {messages.length === 0 && (
              <div className="space-y-2">
                <p className="text-sm text-gray-600">Ask about your projects, tasks, deadlines and workload.</p>
                <div className="flex flex-wrap gap-2">
                  {suggestions.map((s) => (
                    <button key={s} type="button" onClick={() => ask(s)} className="rounded-full border px-3 py-1 text-xs hover:bg-gray-50">{s}</button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              m.role === 'user' ? (
                <div key={i} className="ml-8 rounded-lg bg-primary/10 px-3 py-2 text-sm">{m.text}</div>
              ) : m.role === 'assistant' ? (
                <div key={i} className="mr-2 rounded-lg border px-3 py-2"><AnswerView a={m.answer} /></div>
              ) : m.role === 'saved' ? (
                <div key={i} className="mr-2 rounded-lg border bg-gray-50 px-3 py-2">
                  <div className="mb-1 text-[11px] font-semibold text-gray-500">Saved summary of the answer</div>
                  <p className="whitespace-pre-wrap text-sm text-gray-800">{m.text}</p>
                </div>
              ) : (
                <div key={i} className="mr-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
                  {m.text}
                  {m.retry && <button type="button" onClick={() => ask(m.retry)} className="ml-2 inline-flex items-center gap-1 font-medium underline"><RotateCcw className="h-3.5 w-3.5" />Try again</button>}
                </div>
              )
            ))}
            {busy && <div className="text-sm text-gray-500" aria-live="polite">Looking at your projects…</div>}
            <div ref={endRef} />
          </div>
          )}

          <form className="flex items-end gap-2 border-t p-2" onSubmit={(e) => { e.preventDefault(); ask(text); }}>
            <textarea
              value={text} onChange={(e) => setText(e.target.value)} rows={1} maxLength={1000} aria-label="Your question"
              placeholder="Ask about projects, tasks, deadlines…"
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(text); } }}
              className="max-h-32 min-h-[40px] flex-1 resize-none rounded-md border px-3 py-2 text-base sm:text-sm"
            />
            <button type="submit" disabled={busy || !text.trim()} className="flex h-10 w-10 items-center justify-center rounded-md bg-primary text-white disabled:opacity-50" aria-label="Send">
              <Send className="h-4 w-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
