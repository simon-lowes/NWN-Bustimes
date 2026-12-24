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

  const res = await fetch('/api/ai/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history, location }),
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
