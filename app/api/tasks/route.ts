import { NextRequest, NextResponse } from 'next/server'
import { api, readJson } from '@/lib/api/context'
import { createTask, createTaskSchema } from '@/lib/task-service'

// POST /api/tasks - create a task or subtask (any project team member). The rules are in lib/task-service.ts.
export const POST = api(async (request: NextRequest, ctx) => {
  const body = await readJson(request, createTaskSchema)
  const task = await createTask(ctx, body)
  // keep the legacy { success, task } shape used by existing UI
  return NextResponse.json({ success: true, task, data: task }, { status: 201 })
})
