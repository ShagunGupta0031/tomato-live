import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { pool } from '../db';
import { config } from '../config';
import { auth, currentUser, User } from '../lib/auth';
import { AppError } from '../lib/errors';
import { findOrderFor } from './orders';
import { snapshot } from './tracking';
import { STATUSES } from './stateMachine';

export const supportRouter = Router();

// Why is an order late? Decided by rules on real data, never by the AI.
export function classifyDelay(o: { status: string; paid: boolean; rider_id: string | null; age_min: number; idle_min: number; online: boolean | null }) {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return 'NOT_APPLICABLE';
  if (!o.paid && o.age_min > 5) return 'PAYMENT_PENDING';
  if (o.status === 'PLACED' && o.idle_min > 5) return 'RESTAURANT_NOT_ACCEPTING';
  if (o.status === 'ACCEPTED' && o.idle_min > 20) return 'SLOW_PREPARATION';
  if (o.status === 'READY' && !o.rider_id && o.idle_min > 2) return 'NO_RIDER_AVAILABLE';
  if (o.rider_id && o.online === false) return 'RIDER_SIGNAL_LOST';
  if (o.age_min > 45) return 'SLOW_DELIVERY';
  return 'ON_TIME';
}

const delayQuery = `
  SELECT o.id, o.status, o.paid, o.rider_id,
    EXTRACT(EPOCH FROM now() - o.created_at)::float / 60 AS age_min,
    EXTRACT(EPOCH FROM now() - o.updated_at)::float / 60 AS idle_min,
    l.updated_at > now() - interval '60 seconds' AS online
  FROM orders o LEFT JOIN rider_locations l ON l.rider_id = o.rider_id`;

// The tools. Each one checks that the order belongs to the person asking.
async function runTool(name: string, orderId: string, user: User) {
  await findOrderFor(orderId, user);
  if (name === 'get_order_status') return snapshot(orderId);
  if (name === 'get_delay_reason') {
    const o = (await pool.query(`${delayQuery} WHERE o.id=$1`, [orderId])).rows[0];
    return { reason: classifyDelay(o), minutes_since_order: Math.round(o.age_min) };
  }
  throw new AppError(400, 'UNKNOWN_TOOL', 'Unknown tool');
}

const reasonText: Record<string, string> = {
  PAYMENT_PENDING: 'We have not received your payment yet.',
  RESTAURANT_NOT_ACCEPTING: 'The restaurant has not accepted the order yet.',
  SLOW_PREPARATION: 'The restaurant is taking longer than usual to prepare it.',
  NO_RIDER_AVAILABLE: 'We are still looking for a free rider.',
  RIDER_SIGNAL_LOST: "We have not received the rider's location recently.",
  SLOW_DELIVERY: 'The delivery is taking longer than usual.',
  ON_TIME: 'We do not see any delay right now.',
  NOT_APPLICABLE: '',
};

async function templateAnswer(orderId: string, user: User) {
  const s: any = await runTool('get_order_status', orderId, user);
  const d: any = await runTool('get_delay_reason', orderId, user);
  const eta = s.eta_minutes ? ` Estimated time: ${s.eta_minutes} minutes.` : '';
  return `Your order status is ${s.status}.${eta} ${reasonText[d.reason]}`.trim();
}

// Optional: any OpenAI-compatible model with tool calling. The model only chooses tools.
async function llmAnswer(question: string, orderId: string, user: User) {
  const tools = ['get_order_status', 'get_delay_reason'].map((name) => ({
    type: 'function',
    function: { name, description: `${name} for the customer's current order`, parameters: { type: 'object', properties: {} } },
  }));
  const messages: any[] = [
    { role: 'system', content: 'You are food delivery support. Always call the tools first. Answer in at most 3 sentences using only tool results. Write the status exactly as the tool gives it. Never guess.' },
    { role: 'user', content: question },
  ];
  let usedStatus: string | undefined;
  for (let turn = 0; turn < 3; turn++) {
    const r = await fetch(`${config.llmBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llmApiKey}` },
      body: JSON.stringify({ model: config.llmModel, messages, tools }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`Model returned ${r.status}`);
    const msg = ((await r.json()) as any).choices[0].message;
    if (!msg.tool_calls?.length) {
      // Safety check: reject answers without data or naming a different status.
      const wrong = STATUSES.some((s) => s !== usedStatus && new RegExp(`\\b${s}\\b`, 'i').test(msg.content));
      if (!usedStatus || wrong) throw new Error('Answer was not grounded');
      return msg.content as string;
    }
    messages.push(msg);
    for (const call of msg.tool_calls) {
      const result: any = await runTool(call.function.name, orderId, user);
      if (result.status) usedStatus = result.status;
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error('Too many tool calls');
}

const limiter = rateLimit({
  windowMs: 60_000, limit: 30,
  handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many requests, try again soon')),
});

supportRouter.post('/api/support/ask', limiter, auth('customer'), async (req, res) => {
  const b = z.object({ question: z.string().min(1).max(500), order_id: z.string().uuid().optional() }).parse(req.body);
  const user = currentUser(req);
  const orderId = b.order_id ?? (await pool.query('SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [user.id])).rows[0]?.id;
  if (!orderId) throw new AppError(404, 'ORDER_NOT_FOUND', 'You have no orders yet');
  await findOrderFor(orderId, user);

  let answer: string | undefined;
  let source = 'rules';
  if (config.llmBaseUrl && config.llmApiKey && config.llmModel) {
    try {
      answer = await llmAnswer(b.question, orderId, user);
      source = 'llm';
    } catch (e) {
      console.error('AI fallback:', (e as Error).message);
    }
  }
  answer ??= await templateAnswer(orderId, user);
  const status: any = await runTool('get_order_status', orderId, user);
  res.json({ answer, order_id: orderId, status: status.status, source });
});

supportRouter.get('/api/admin/delays', auth('admin'), async (_req, res) => {
  const { rows } = await pool.query(`${delayQuery} WHERE o.status NOT IN ('DELIVERED','CANCELLED') ORDER BY o.created_at LIMIT 200`);
  res.json({ delays: rows.map((o) => ({ order_id: o.id, status: o.status, reason: classifyDelay(o) })).filter((d) => d.reason !== 'ON_TIME') });
});
