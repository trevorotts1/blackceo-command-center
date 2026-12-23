import { NextRequest, NextResponse } from 'next/server';
import { getDb, queryAll, queryOne, run } from '@/lib/db';
import { getOpenClawClient } from '@/lib/openclaw/client';
import { broadcast } from '@/lib/events';
import { activeCardSql } from '@/lib/agents/active-card';
import { extractJSON, PLANNING_PROTOCOL } from '@/lib/planning-utils';
import { recordStatusEvent } from '@/lib/task-lifecycle';
import { PLANNING_PENDING_KEY } from '@/lib/task-dispatcher';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
// File system imports removed - using OpenClaw API instead

// Planning session prefix for OpenClaw (must match agent:main: format)
const PLANNING_SESSION_PREFIX = 'agent:main:planning:';

// GET /api/tasks/[id]/planning - Get planning state
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: taskId } = await params;

  try {
    // Get task
    const task = getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as {
      id: string;
      title: string;
      description: string;
      status: string;
      planning_session_key?: string;
      planning_messages?: string;
      planning_complete?: number;
      planning_spec?: string;
      planning_agents?: string;
      planning_dispatch_error?: string;
    } | undefined;
    
    if (!task) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Parse planning messages from JSON
    const messages = task.planning_messages ? JSON.parse(task.planning_messages) : [];

    // Find the latest question (last assistant message with question structure)
    // Only an UNANSWERED question is current: if the last message is the
    // user's answer, the next question has not arrived yet.
    const lastAssistantMessage = [...messages].reverse().find((m: { role: string }) => m.role === 'assistant');
    let currentQuestion = null;
    let malformedReply: string | undefined;

    if (lastAssistantMessage && messages[messages.length - 1]?.role === 'assistant') {
      // Use extractJSON to handle code blocks and surrounding text
      const parsed = extractJSON(lastAssistantMessage.content);
      if (parsed && 'question' in parsed) {
        currentQuestion = parsed;
      } else if (!task.planning_complete && !(parsed && 'status' in parsed)) {
        // Stored but unusable reply: show it with a Try again, never hang.
        malformedReply = lastAssistantMessage.content;
      }
    }

    return NextResponse.json({
      taskId,
      sessionKey: task.planning_session_key,
      messages,
      currentQuestion,
      malformedReply,
      isComplete: !!task.planning_complete,
      dispatchError: task.planning_dispatch_error || undefined,
      spec: task.planning_spec ? JSON.parse(task.planning_spec) : null,
      agents: task.planning_agents ? JSON.parse(task.planning_agents) : null,
      isStarted: messages.length > 0,
    });
  } catch (error) {
    console.error('Failed to get planning state:', error);
    return NextResponse.json({ error: 'Failed to get planning state' }, { status: 500 });
  }
}

// POST /api/tasks/[id]/planning - Start planning session
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: taskId } = await params;

  try {
    // Get task
    const task = getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as {
      id: string;
      title: string;
      description: string;
      status: string;
      workspace_id: string;
      planning_session_key?: string;
      planning_messages?: string;
    } | undefined;

    if (!task) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Check if planning already started
    if (task.planning_session_key && task.planning_session_key !== PLANNING_PENDING_KEY) {
      return NextResponse.json({ error: 'Planning already started', sessionKey: task.planning_session_key }, { status: 400 });
    }

    // Check if there are other orchestrators available before starting planning with the default master agent
    // Get the default master agent for this workspace
    const defaultMaster = queryOne<{ id: string }>(
      `SELECT a.id FROM agents a WHERE a.is_master = 1 AND a.workspace_id = ? AND ${activeCardSql('a')} ORDER BY a.created_at ASC LIMIT 1`,
      [task.workspace_id]
    );

    const otherOrchestrators = queryAll<{
      id: string;
      name: string;
      role: string;
    }>(
      `SELECT a.id, a.name, a.role
       FROM agents a
       WHERE a.is_master = 1
       AND a.id != ?
       AND a.workspace_id = ?
       AND a.status != 'offline' AND ${activeCardSql('a')}`,
      [defaultMaster?.id ?? '', task.workspace_id]
    );

    if (otherOrchestrators.length > 0) {
      return NextResponse.json({
        error: 'Other orchestrators available',
        message: `There ${otherOrchestrators.length === 1 ? 'is' : 'are'} ${otherOrchestrators.length} other orchestrator${otherOrchestrators.length === 1 ? '' : 's'} available in this workspace: ${otherOrchestrators.map(o => o.name).join(', ')}. Please assign this task to them directly.`,
        otherOrchestrators,
      }, { status: 409 }); // 409 Conflict
    }

    // Create session key for this planning task
    const sessionKey = `${PLANNING_SESSION_PREFIX}${taskId}`;

    // Build the initial planning prompt
    const planningPrompt = `PLANNING REQUEST

Task Title: ${task.title}
Task Description: ${task.description || 'No description provided'}

You are starting a planning session for this task.

${PLANNING_PROTOCOL}

Now generate your FIRST question to understand what the user needs. Questions must be multiple choice, include an "Other" option, and be specific to THIS task, not generic. Respond with ONLY the question JSON.`;

    // Connect to OpenClaw and send the planning request. A gateway failure
    // gets its own 502 so the Planning tab can say so in plain words.
    try {
      const client = getOpenClawClient();
      if (!client.isConnected()) {
        await client.connect();
      }
      await client.call('chat.send', {
        sessionKey: sessionKey,
        message: planningPrompt,
        idempotencyKey: `planning-start-${taskId}-${Date.now()}`,
      });
    } catch (gatewayError) {
      console.error('Failed to reach OpenClaw to start planning:', gatewayError);
      return NextResponse.json({
        error: 'Failed to start planning: could not reach your AI assistant',
        reason: 'gateway_unreachable',
      }, { status: 502 });
    }

    // Store the session key and initial message
    const messages = [{ role: 'user', content: planningPrompt, timestamp: Date.now() }];

    // U99-RAW-STATUS-WRITER: compound single-row UPDATE (planning_session_key
    // / planning_messages must land atomically with the status flip); audited
    // immediately below via recordStatusEvent (DISP-10).
    getDb().prepare(`
      UPDATE tasks
      SET planning_session_key = ?, planning_messages = ?, status = 'backlog'
      WHERE id = ?
    `).run(sessionKey, JSON.stringify(messages), taskId);
    recordStatusEvent(taskId, task.status, 'backlog', {
      actor: 'planning-start',
      reason: 'planning session started',
    });

    // Return immediately - frontend will poll for updates
    // This eliminates the aggressive polling loop that was making 30+ OpenClaw API calls
    return NextResponse.json({
      success: true,
      sessionKey,
      messages,
      note: 'Planning started. Poll GET endpoint for updates.',
    });
  } catch (error) {
    console.error('Failed to start planning:', error);
    return NextResponse.json({ error: 'Failed to start planning: ' + (error as Error).message }, { status: 500 });
  }
}

// DELETE /api/tasks/[id]/planning - Cancel planning session
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: taskId } = await params;

  try {
    // Get task to check session key
    const task = queryOne<{
      id: string;
      planning_session_key?: string;
      status: string;
    }>(
      'SELECT * FROM tasks WHERE id = ?',
      [taskId]
    );

    if (!task) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Clear planning-related fields
    // U99-RAW-STATUS-WRITER: compound single-row UPDATE (the planning_* reset
    // must land atomically with the status flip); audited immediately below
    // via recordStatusEvent (DISP-10).
    run(`
      UPDATE tasks
      SET planning_session_key = NULL,
          planning_messages = NULL,
          planning_complete = 0,
          planning_spec = NULL,
          planning_agents = NULL,
          status = 'backlog',
          updated_at = datetime('now')
      WHERE id = ?
    `, [taskId]);
    recordStatusEvent(taskId, task.status, 'backlog', {
      actor: 'planning-cancel',
      reason: 'planning session cancelled',
    });

    // Broadcast task update
    const updatedTask = queryOne('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (updatedTask) {
      broadcast({
        type: 'task_updated',
        payload: updatedTask as any, // Cast to any to satisfy SSEEvent payload union type
      });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to cancel planning:', error);
    return NextResponse.json({ error: 'Failed to cancel planning: ' + (error as Error).message }, { status: 500 });
  }
}
