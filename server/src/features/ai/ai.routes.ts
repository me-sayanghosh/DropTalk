import { isEncryptedRoom } from '../rooms/encryption';
import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../../shared/middleware/auth';
import { checkSocketRateLimit } from '../../shared/middleware/rateLimit';
import { Message } from '../messages/message.model';
import { Room } from '../rooms/room.model';
import { getErrorMessage } from '../../shared/utils/helpers';

const router = Router();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent';

interface PopulatedMessage {
  sender?: { username?: string } | null;
  text?: string;
}

class HttpRouteError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function fetchMemberMessages(roomId: string, userId: string, limit: number) {
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    throw new HttpRouteError(400, 'invalid roomId');
  }
  const room = await Room.findById(roomId);
  if (!room) throw new HttpRouteError(404, 'room not found');
  if (!room.members.some((m) => m.user.toString() === userId)) {
    throw new HttpRouteError(403, 'not a member');
  }
  // The server only holds ciphertext here, which an AI summary could not read, and it
  // would be sent to a third-party model.
  if (isEncryptedRoom(room)) {
    throw new HttpRouteError(400, 'AI features are not available in end-to-end encrypted chats');
  }

  return Message.find({
    room: room.id,
    deleted: false,
    deletedFor: { $ne: userId },
    parentMessage: null,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  })
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate<{ sender: { username?: string } | null }>('sender', 'username')
    .lean<PopulatedMessage[]>();
}

function formatChatLog(messages: PopulatedMessage[]) {
  return [...messages]
    .reverse()
    .map((m) => `${m.sender?.username || 'unknown'}: ${m.text || ''}`)
    .join('\n');
}

async function generateGeminiText(prompt: string): Promise<string> {
  const response = await fetch(`${GEMINI_BASE}?key=${GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
  });

  const data = (await response.json()) as {
    error?: { message?: string };
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  if (!response.ok) throw new HttpRouteError(502, data.error?.message || 'Gemini API error');
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

function sendAiError(res: import('express').Response, err: unknown) {
  const status = err instanceof HttpRouteError ? err.status : 500;
  return res.status(status).json({ error: getErrorMessage(err) });
}

router.post('/:roomId/summarize', requireAuth, async (req, res) => {
  try {
    const allowed = await checkSocketRateLimit(req.user.id, 'ai', { windowMs: 60000, max: 20 });
    if (!allowed) return res.status(429).json({ error: 'AI rate limit exceeded' });

    const messages = await fetchMemberMessages(String(req.params.roomId), req.user.id, 200);

    if (!GEMINI_API_KEY) {
      if (messages.length === 0) {
        return res.json({ summary: 'No messages to summarize yet.' });
      }
      const participants = Array.from(new Set(messages.map((m) => m.sender?.username).filter(Boolean)));
      return res.json({
        summary: `Summary of recent conversation (${messages.length} messages) involving ${participants.join(', ') || 'members'}. (Configure GEMINI_API_KEY for generative AI summaries).`,
      });
    }

    const chatLog = formatChatLog(messages);
    const prompt = `Summarize the following chat conversation concisely. Highlight key topics, decisions, and action items. Be brief (under 200 words).\n\nChat log:\n${chatLog || '(empty chat)'}`;
    const summary = (await generateGeminiText(prompt)) || 'No summary available.';
    res.json({ summary });
  } catch (err) {
    sendAiError(res, err);
  }
});

router.post('/:roomId/suggest', requireAuth, async (req, res) => {
  try {
    const allowed = await checkSocketRateLimit(req.user.id, 'ai', { windowMs: 60000, max: 20 });
    if (!allowed) return res.status(429).json({ error: 'AI rate limit exceeded' });

    const { message } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message required' });
    }
    const cleanInput = message.trim().slice(0, 1000);

    const recent = await fetchMemberMessages(String(req.params.roomId), req.user.id, 50);

    if (!GEMINI_API_KEY) {
      return res.json({
        suggestions: [
          `Thanks, I will look into "${cleanInput.slice(0, 30)}" shortly!`,
          'Could you provide a few more details?',
          "Sounds good! Let's proceed with that.",
        ],
      });
    }

    const context = formatChatLog(recent);
    const prompt = `You are an AI assistant inside a group chat. Given the recent conversation context and the user's incomplete message, suggest 3 short completion options (each under 30 words). Return ONLY a JSON array of 3 strings, nothing else.\n\nRecent context:\n${context}\n\nUser's message: ${cleanInput}`;
    const text = (await generateGeminiText(prompt)) || '[]';

    let suggestions: string[] = [];
    try {
      const cleaned = text.replace(/```json\n?|```/g, '').trim();
      const match = cleaned.match(/\[[\s\S]*?\]/);
      const parsed: unknown = JSON.parse(match ? match[0] : cleaned);
      if (Array.isArray(parsed)) {
        suggestions = parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 3);
      }
    } catch {
      suggestions = [];
    }
    if (suggestions.length === 0) {
      suggestions = ['Sounds good!', 'Understood, on it.', 'Let me check that.'];
    }

    res.json({ suggestions });
  } catch (err) {
    sendAiError(res, err);
  }
});

export default router;
