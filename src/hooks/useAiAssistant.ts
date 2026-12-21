import { useEffect, useState } from 'react';
import { askBusQuestion, AiResponse, ChatMessage } from '../services/aiService';
import { LatestRequestGuard } from '../utils/requestGuard';

export function useAiAssistant() {
  const [query, setQuery] = useState('');
  const [aiResponse, setAiResponse] = useState<AiResponse | null>(null);
  const [isAiLoading, setIsAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [requestGuard] = useState(() => new LatestRequestGuard());

  useEffect(() => () => {
    requestGuard.cancel();
  }, [requestGuard]);

  const handleAskQuestion = async (questionToAsk: string, requiresLocation = false) => {
    if (!questionToAsk.trim()) return;

    await requestGuard.run(
      async (handle) => {
        let effectiveQuestion = questionToAsk;
        let location: { lat: number; lng: number } | undefined;

        if (requiresLocation || effectiveQuestion.toLowerCase().includes('to town')) {
          try {
            location = await new Promise<{ lat: number; lng: number }>((resolve, reject) => {
              navigator.geolocation.getCurrentPosition(
                (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
                (err) => reject(err),
                { timeout: 10000 }
              );
            });
          } catch (err) {
            if (!handle.isCurrent()) return;
            console.warn('Geolocation failed or denied', err);
            effectiveQuestion += ' (User location unavailable, assume they are in North West Norfolk)';
          }
        }

        if (!handle.isCurrent()) return;

        const response = await askBusQuestion(effectiveQuestion, history, location, handle.signal);
        if (!handle.isCurrent()) return;

        setAiResponse(response);
        setHistory((prev) => [
          ...prev,
          { role: 'user', text: effectiveQuestion },
          { role: 'model', text: response.text },
        ]);
      },
      {
        onStart: () => {
          setQuery(questionToAsk);
          setIsAiLoading(true);
          setAiError(null);
          setAiResponse(null);
        },
        onError: () => {
          setAiError('Sorry, something went wrong. Please try again.');
        },
        onFinish: () => {
          setIsAiLoading(false);
        },
      },
    );
  };

  const clearResponse = () => {
    requestGuard.cancel();
    setQuery('');
    setAiResponse(null);
    setAiError(null);
    setIsAiLoading(false);
    setHistory([]);
  };

  return { query, setQuery, aiResponse, isAiLoading, aiError, handleAskQuestion, clearResponse };
}
