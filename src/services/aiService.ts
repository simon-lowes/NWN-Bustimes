export interface AiResponse {
  text: string;
  links: Array<{ title: string; uri: string }>;
}

export interface ChatMessage {
  role: 'user' | 'model';
  text: string;
}

/** The server's own explanation of a rate limit, safe to show to the visitor. */
class AiLimitError extends Error {}

export function aiErrorMessage(err: unknown): string {
  return err instanceof AiLimitError
    ? err.message
    : 'Sorry, something went wrong. Please try again.';
}

export async function askBusQuestion(
  question: string,
  history?: ChatMessage[],
  location?: { lat: number; lng: number },
  signal?: AbortSignal,
): Promise<AiResponse> {
  // Combine caller's abort signal with a 45s timeout (allows 30s Gemini + network overhead)
  const timeout = AbortSignal.timeout(45_000);
  const combined = signal
    ? AbortSignal.any([signal, timeout])
    : timeout;

  // Send only the earlier turns the server uses: it drops any over 500 characters (server.ts)
  // and keeps the last 20, counting this question (server/aiService.ts). Sending the whole
  // chat outgrew its 16 KB limit, and from then on every question in that chat failed.
  const recentHistory = history?.filter((turn) => turn.text.length <= 500).slice(-19);

  const res = await fetch('/api/ai/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history: recentHistory, location }),
    signal: combined,
  });

  if (res.status === 429) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (typeof body?.error === 'string') throw new AiLimitError(body.error);
  }

  if (!res.ok) {
    throw new Error(`AI request failed: ${res.status}`);
  }

  return res.json() as Promise<AiResponse>;
}
