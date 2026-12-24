import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiErrorMessage, askBusQuestion } from '../src/services/aiService.js';

/** The message a visitor sees when the server answers with this response. */
async function messageShownFor(response: Response): Promise<string> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => response;
  try {
    await askBusQuestion('Next bus?');
  } catch (err) {
    return aiErrorMessage(err);
  } finally {
    globalThis.fetch = realFetch;
  }
  throw new Error('expected askBusQuestion to fail');
}

const GENERIC = 'Sorry, something went wrong. Please try again.';

test('a rate limit response shows the visitor the server explanation', async () => {
  const shown = await messageShownFor(Response.json({ error: 'Please try again tomorrow.' }, { status: 429 }));
  assert.equal(shown, 'Please try again tomorrow.');
});

test('other failures show the generic message, not server details', async () => {
  assert.equal(await messageShownFor(Response.json({ error: 'AI request failed' }, { status: 500 })), GENERIC);
  assert.equal(await messageShownFor(new Response('<html>rate limited</html>', { status: 429 })), GENERIC);
  assert.equal(aiErrorMessage(new TypeError('fetch failed')), GENERIC);
});
