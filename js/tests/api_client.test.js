const test = require('node:test');
const assert = require('node:assert');
const { fibonacciRetryDelayMs, isTransientNetworkError, parseRetryDelayMs } = require('../api_client.js');

test('provider defaults - local providers are removed and custom uses the local server URL', () => {
  const { PROVIDER_DEFAULTS } = require('../api_client.js');
  assert.strictEqual(PROVIDER_DEFAULTS.custom.baseUrl, 'http://localhost:11434/v1');
  assert.strictEqual(PROVIDER_DEFAULTS.custom.requiresApiKey, false);
  assert.strictEqual(PROVIDER_DEFAULTS.ollama, undefined);
  assert.strictEqual(PROVIDER_DEFAULTS.lmstudio, undefined);
  assert.strictEqual(PROVIDER_DEFAULTS.vllm, undefined);
});

test('parseRetryDelayMs - should extract delay from retry-after header (integer)', (t) => {
  const headers = new Map();
  headers.set('retry-after', '15');
  const delay = parseRetryDelayMs('', headers);
  assert.strictEqual(delay, 15000);
});

test('parseRetryDelayMs - should extract delay from retry-after header (float)', (t) => {
  const headers = new Map();
  headers.set('retry-after', '2.5');
  const delay = parseRetryDelayMs('', headers);
  // Math.ceil(2.5) * 1000 = 3000
  assert.strictEqual(delay, 3000);
});

test('parseRetryDelayMs - should fallback to regex if header is missing', (t) => {
  const headers = new Map();
  const delay = parseRetryDelayMs('Rate limit exceeded. Please retry in 10s.', headers);
  assert.strictEqual(delay, 10000);
});

test('parseRetryDelayMs - should fallback to regex if headers not provided', (t) => {
  const delay = parseRetryDelayMs('Rate limit exceeded. Please retry in 10s.');
  assert.strictEqual(delay, 10000);
});

test('parseRetryDelayMs - should extract delay from "retry after Xs" message', (t) => {
  const delay = parseRetryDelayMs('retry after 12 s', null);
  assert.strictEqual(delay, 12000);
});

test('parseRetryDelayMs - should extract delay from "retry in X" message', (t) => {
  const delay = parseRetryDelayMs('retry in 5', null);
  assert.strictEqual(delay, 5000);
});

test('parseRetryDelayMs - should extract delay from "Xs" message', (t) => {
  const delay = parseRetryDelayMs('Please wait 3.14s before trying again.', null);
  assert.strictEqual(delay, 4000); // Math.ceil(3.14) = 4, 4 * 1000 = 4000
});

test('parseRetryDelayMs - should return 5000ms if no match is found', (t) => {
  const delay = parseRetryDelayMs('An unknown error occurred.', null);
  assert.strictEqual(delay, 5000);
});

test('parseRetryDelayMs - should handle invalid header value', (t) => {
  const headers = new Map();
  headers.set('retry-after', 'invalid');
  const delay = parseRetryDelayMs('An unknown error occurred.', headers);
  assert.strictEqual(delay, 5000);
});

test('parseRetryDelayMs - should return negative delay if negative header value provided', (t) => {
  // Although ideally it shouldn't be negative, this documents current behavior
  const headers = new Map();
  headers.set('retry-after', '-5');
  const delay = parseRetryDelayMs('An unknown error occurred.', headers);
  assert.strictEqual(delay, -5000);
});

test('fibonacciRetryDelayMs - follows Fibonacci intervals capped at five hours', () => {
  assert.deepStrictEqual(
    [0, 1, 2, 3, 4, 13, 14, 15].map(index => fibonacciRetryDelayMs(index)),
    [30000, 30000, 60000, 90000, 150000, 11310000, 18000000, 18000000]
  );
});

test('isTransientNetworkError - recognizes interrupted response bodies but not cancellation', () => {
  assert.strictEqual(
    isTransientNetworkError(new TypeError('Content-Length header of network response exceeds response Body')),
    true
  );
  assert.strictEqual(isTransientNetworkError(new TypeError('Failed to fetch')), true);
  assert.strictEqual(isTransientNetworkError(new SyntaxError('Unexpected end of JSON input')), true);

  const abortError = new Error('The operation was aborted');
  abortError.name = 'AbortError';
  assert.strictEqual(isTransientNetworkError(abortError), false);
  assert.strictEqual(isTransientNetworkError(new Error('Invalid request payload')), false);
});

test('delay - should resolve after the specified time', async (t) => {
  const { delay } = require('../api_client.js');

  const startTime = Date.now();
  const delayMs = 100;

  await delay(delayMs);

  const elapsedTime = Date.now() - startTime;

  // Set a reasonable tolerance window because setTimeout isn't perfectly exact
  assert.ok(elapsedTime >= delayMs - 10, `Elapsed time ${elapsedTime}ms should be at least ~${delayMs}ms`);
  assert.ok(elapsedTime < delayMs + 100, `Elapsed time ${elapsedTime}ms should not significantly exceed ${delayMs}ms`);
});

test('extractReasoning - should return structuredReasoning and original text if no tags are present', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('some raw text', 'this is structured reasoning');
  assert.deepStrictEqual(result, { text: 'some raw text', reasoning: 'this is structured reasoning' });
});

test('extractReasoning - should extract reasoning from <think> tags', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('<think>I need to do X</think> And then Y');
  assert.deepStrictEqual(result, { text: 'And then Y', reasoning: 'I need to do X' });
});

test('extractReasoning - should handle multiline reasoning in <think> tags', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('<think>\nLine 1\nLine 2\n</think>\nFinal answer');
  assert.deepStrictEqual(result, { text: 'Final answer', reasoning: 'Line 1\nLine 2' });
});

test('extractReasoning - should extract reasoning from <thought> tags', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('<thought>I need to do X</thought> And then Y');
  assert.deepStrictEqual(result, { text: 'And then Y', reasoning: 'I need to do X' });
});

test('extractReasoning - should combine structuredReasoning and extracted tags', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('<think>tag reasoning</think> some text', 'structured');
  assert.deepStrictEqual(result, { text: 'some text', reasoning: 'structured\n\ntag reasoning' });
});

test('extractReasoning - should handle multiple tag traces', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('<think>part 1</think> middle <think>part 2</think> end');
  assert.deepStrictEqual(result, { text: 'middle  end', reasoning: 'part 1\n\npart 2' });
});

test('extractReasoning - should handle unclosed reasoning tags', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('Some text before <think>unclosed thought process...');
  assert.deepStrictEqual(result, { text: 'Some text before', reasoning: 'unclosed thought process...' });
});

test('extractReasoning - should handle empty or missing inputs gracefully', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result1 = extractReasoning(null, null);
  assert.deepStrictEqual(result1, { text: '', reasoning: '' });

  const result2 = extractReasoning(undefined, undefined);
  assert.deepStrictEqual(result2, { text: '', reasoning: '' });
});

test('extractReasoning - should ignore empty tags', (t) => {
  const { extractReasoning } = require('../api_client.js');
  const result = extractReasoning('<think></think> <thought>   </thought> Final answer');
  assert.deepStrictEqual(result, { text: 'Final answer', reasoning: '' });
});


test('completeChat - Anthropic omits temperature when reasoning is enabled', async (t) => {
  const { completeChat } = require('../api_client.js');
  let fetchArgs = null;
  global.fetch = async (url, options) => {
    fetchArgs = { url, options };
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'Anthropic response' }],
        usage: { input_tokens: 10, output_tokens: 10 }
      })
    };
  };

  const config = {
    provider: 'anthropic',
    model: 'claude-test',
    temperature: 0.7,
    enableReasoning: true,
    reasoningBudget: 1024,
    apiKey: 'test'
  };

  await completeChat(config, [{ role: 'user', content: 'test' }]);
  
  const payload = JSON.parse(fetchArgs.options.body);
  assert.strictEqual(payload.temperature, undefined, 'Temperature should be omitted when reasoning is enabled');
  assert.ok(payload.thinking, 'Thinking config should be present');

  global.fetch = undefined;
});

test('completeChat - Anthropic includes temperature when reasoning is disabled', async (t) => {
  const { completeChat } = require('../api_client.js');
  let fetchArgs = null;
  global.fetch = async (url, options) => {
    fetchArgs = { url, options };
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'Anthropic response' }],
        usage: { input_tokens: 10, output_tokens: 10 }
      })
    };
  };

  const config = {
    provider: 'anthropic',
    model: 'claude-test',
    temperature: 0.7,
    enableReasoning: false,
    apiKey: 'test'
  };

  await completeChat(config, [{ role: 'user', content: 'test' }]);
  
  const payload = JSON.parse(fetchArgs.options.body);
  assert.strictEqual(payload.temperature, 0.7, 'Temperature should be included when reasoning is disabled');
  assert.strictEqual(payload.thinking, undefined, 'Thinking config should be omitted');

  global.fetch = undefined;
});

test('completeChat - OpenAI compatible API does not hardcode Gemini fallback', async (t) => {
  const { completeChat } = require('../api_client.js');
  let fetchCalls = 0;
  global.fetch = async (url, options) => {
    fetchCalls++;
    // Simulate a failure on the custom proxy
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: { message: "Not found on proxy" } }),
      headers: new Map()
    };
  };

  const config = {
    provider: 'gemini',
    baseUrl: 'https://my-custom-proxy.com/v1/chat/completions',
    model: 'gemini-1.5-pro',
    apiKey: 'test',
    maxRetries: 0 // avoid sleep loop
  };

  try {
    await completeChat(config, [{ role: 'user', content: 'test' }]);
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.match(err.message, /Not found on proxy/);
  }
  
  // fetch should only be called once, no fallback to generativelanguage.googleapis.com
  assert.strictEqual(fetchCalls, 1);

  global.fetch = undefined;
});

test('completeChat - returns actualModel and systemFingerprint from OpenAI response', async (t) => {
  const { completeChat } = require('../api_client.js');
  global.fetch = async (url, options) => {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'gpt-4o-2024-08-06',
        system_fingerprint: 'fp_44709d6fcb',
        choices: [{ message: { content: 'test response' } }],
        usage: { prompt_tokens: 5, completion_tokens: 10 }
      }),
      headers: new Map()
    };
  };

  const config = { provider: 'openai', model: 'gpt-4o', apiKey: 'test' };
  const res = await completeChat(config, [{ role: 'user', content: 'test' }]);
  assert.strictEqual(res.actualModel, 'gpt-4o-2024-08-06');
  assert.strictEqual(res.systemFingerprint, 'fp_44709d6fcb');
  assert.strictEqual(res.text, 'test response');

  global.fetch = undefined;
});

test('completeChat - returns actualModel and systemFingerprint from Gemini response', async (t) => {
  const { completeChat } = require('../api_client.js');
  global.fetch = async (url, options) => {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        modelVersion: 'gemini-1.5-flash-001',
        candidates: [{ content: { parts: [{ text: 'gemini response' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 10 }
      }),
      headers: new Map()
    };
  };

  const config = { provider: 'gemini', model: 'gemini-1.5-flash', apiKey: 'test' };
  const res = await completeChat(config, [{ role: 'user', content: 'test' }]);
  assert.strictEqual(res.actualModel, 'gemini-1.5-flash-001');
  assert.strictEqual(res.systemFingerprint, null);
  assert.strictEqual(res.text, 'gemini response');

  global.fetch = undefined;
});

test('completeChat - retries temporary Gemini 503 errors with Fibonacci backoff', async () => {
  const { completeChat } = require('../api_client.js');
  const originalFetch = global.fetch;
  const statusUpdates = [];
  let fetchCalls = 0;

  global.fetch = async () => {
    fetchCalls++;
    if (fetchCalls <= 2) {
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: { message: 'This model is currently experiencing high demand.' } }),
        headers: new Map()
      };
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({
        modelVersion: 'gemini-test',
        candidates: [{ content: { parts: [{ text: '4' }] } }],
        usageMetadata: {}
      }),
      headers: new Map()
    };
  };

  try {
    const result = await completeChat(
      {
        provider: 'gemini',
        model: 'gemini-test',
        apiKey: 'test',
        maxRetries: 2,
        retryBaseDelayMs: 1
      },
      [{ role: 'user', content: 'test' }],
      status => statusUpdates.push(status)
    );

    assert.strictEqual(fetchCalls, 3);
    assert.strictEqual(result.text, '4');
    assert.ok(statusUpdates.some(status => /Temporary provider error \(503\)/.test(status)));
  } finally {
    global.fetch = originalFetch;
  }
});

test('completeChat - retries an interrupted response body', async () => {
  const { completeChat } = require('../api_client.js');
  const originalFetch = global.fetch;
  const statusUpdates = [];
  let fetchCalls = 0;

  global.fetch = async () => {
    fetchCalls++;
    if (fetchCalls === 1) {
      throw new TypeError('Content-Length header of network response exceeds response Body');
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'gemma4:31b',
        choices: [{ message: { content: '4' } }],
        usage: {}
      }),
      headers: new Map()
    };
  };

  try {
    const result = await completeChat(
      {
        provider: 'ollama_cloud',
        model: 'gemma4:31b',
        apiKey: 'test',
        maxRetries: 1,
        retryBaseDelayMs: 1
      },
      [{ role: 'user', content: 'test' }],
      status => statusUpdates.push(status)
    );

    assert.strictEqual(fetchCalls, 2);
    assert.strictEqual(result.text, '4');
    assert.ok(statusUpdates.some(status => /Temporary network error/.test(status)));
  } finally {
    global.fetch = originalFetch;
  }
});

test('completeChat - does not retry non-transient provider errors', async () => {
  const { completeChat } = require('../api_client.js');
  const originalFetch = global.fetch;
  let fetchCalls = 0;

  global.fetch = async () => {
    fetchCalls++;
    return {
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'Invalid request' } }),
      headers: new Map()
    };
  };

  try {
    await assert.rejects(
      completeChat(
        { provider: 'gemini', model: 'gemini-test', apiKey: 'test', retryBaseDelayMs: 1 },
        [{ role: 'user', content: 'test' }]
      ),
      /Gemini API Error \[400\]/
    );
    assert.strictEqual(fetchCalls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('fetchAvailableModels - exposes network failures to the caller', async (t) => {
  const { fetchAvailableModels } = require('../api_client.js');
  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  try {
    await assert.rejects(
      fetchAvailableModels('custom', 'https://example.test/v1', ''),
      /Could not fetch models from \/models endpoint: Failed to fetch/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('fetchAvailableModels - exposes unsuccessful HTTP responses to the caller', async (t) => {
  const { fetchAvailableModels } = require('../api_client.js');
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    status: 503,
    statusText: 'Service Unavailable',
    json: async () => ({ error: { message: 'Provider unavailable' } })
  });

  try {
    await assert.rejects(
      fetchAvailableModels('custom', 'https://example.test/v1', ''),
      /Models API error \[503\]: Provider unavailable/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('completeChat - Anthropic defaults max_tokens to 8192 for modern models and 4096 for legacy Claude 3.0', async () => {
  const { completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const sentMaxTokens = {};

  global.fetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    sentMaxTokens[payload.model] = payload.max_tokens;
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 }
      })
    };
  };

  try {
    const models = [
      'claude-haiku-5-5',
      'claude-3-5-haiku-20241022',
      'claude-3-7-sonnet-20250219',
      'claude-3-haiku-20240307',
      'claude-3-opus-20240229'
    ];
    for (const model of models) {
      await completeChat({ provider: 'anthropic', model, apiKey: 'test' }, [{ role: 'user', content: 'test' }]);
    }

    assert.strictEqual(sentMaxTokens['claude-haiku-5-5'], 8192);
    assert.strictEqual(sentMaxTokens['claude-3-5-haiku-20241022'], 8192);
    assert.strictEqual(sentMaxTokens['claude-3-7-sonnet-20250219'], 8192);
    assert.strictEqual(sentMaxTokens['claude-3-haiku-20240307'], 4096);
    assert.strictEqual(sentMaxTokens['claude-3-opus-20240229'], 4096);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('fetchAvailableModels - caches Anthropic max_tokens and caps non-streaming requests at 16384', async () => {
  const { fetchAvailableModels, completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const sentMaxTokens = {};

  global.fetch = async (url, options) => {
    if (String(url).endsWith('/models')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: 'claude-high', max_tokens: 64000 },
            { id: 'claude-mid', max_tokens: 8192 },
            { id: 'claude-low', max_tokens: 4096 }
          ]
        })
      };
    }
    const payload = JSON.parse(options.body);
    sentMaxTokens[payload.model] = payload.max_tokens;
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 }
      })
    };
  };

  try {
    const ids = await fetchAvailableModels('anthropic', 'https://api.anthropic.com/v1', 'test');
    assert.deepStrictEqual(ids, ['claude-high', 'claude-mid', 'claude-low']);

    for (const model of ids) {
      await completeChat({ provider: 'anthropic', model, apiKey: 'test' }, [{ role: 'user', content: 'test' }]);
    }

    assert.strictEqual(sentMaxTokens['claude-high'], 16384);
    assert.strictEqual(sentMaxTokens['claude-mid'], 8192);
    assert.strictEqual(sentMaxTokens['claude-low'], 4096);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('completeChat - Anthropic retries once on 400 max_tokens error and caches parsed limit', async () => {
  const { completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const attempts = [];

  global.fetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    attempts.push(payload.max_tokens);
    if (payload.max_tokens > 4096) {
      return {
        ok: false,
        status: 400,
        headers: new Map(),
        json: async () => ({
          error: {
            message: 'max_tokens: 8192 > 4096, which is the maximum allowed number of output tokens for claude-custom-model'
          }
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 }
      })
    };
  };

  try {
    const config = { provider: 'anthropic', model: 'claude-custom-model', apiKey: 'test' };
    const first = await completeChat(config, [{ role: 'user', content: 'test' }]);
    assert.strictEqual(first.text, 'ok');
    assert.deepStrictEqual(attempts, [8192, 4096]);

    await completeChat(config, [{ role: 'user', content: 'test 2' }]);
    assert.deepStrictEqual(attempts, [8192, 4096, 4096]);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('completeChat - Anthropic respects explicit maxTokens and does not downgrade on 400', async () => {
  const { completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const attempts = [];

  global.fetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    attempts.push(payload.max_tokens);
    return {
      ok: false,
      status: 400,
      headers: new Map(),
      json: async () => ({
        error: {
          message: 'max_tokens: 12000 > 4096, which is the maximum allowed number of output tokens for claude-custom-model'
        }
      })
    };
  };

  try {
    await assert.rejects(
      completeChat(
        { provider: 'anthropic', model: 'claude-custom-model', maxTokens: 12000, apiKey: 'test' },
        [{ role: 'user', content: 'test' }]
      ),
      /Anthropic API Error \[400\]/
    );
    assert.deepStrictEqual(attempts, [12000]);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('completeChat - Anthropic extended thinking preserves visible-text headroom', async () => {
  const { fetchAvailableModels, completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const payloads = [];

  global.fetch = async (url, options) => {
    if (String(url).endsWith('/models')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ id: 'claude-high-think', max_tokens: 64000 }]
        })
      };
    }
    payloads.push(JSON.parse(options.body));
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 }
      })
    };
  };

  try {
    await completeChat(
      { provider: 'anthropic', model: 'claude-unknown-think', enableReasoning: true, reasoningBudget: 1024, apiKey: 'test' },
      [{ role: 'user', content: 'test' }]
    );
    await completeChat(
      { provider: 'anthropic', model: 'claude-unknown-think', enableReasoning: true, reasoningBudget: 8192, apiKey: 'test' },
      [{ role: 'user', content: 'test' }]
    );
    await fetchAvailableModels('anthropic', 'https://api.anthropic.com/v1', 'test');
    await completeChat(
      { provider: 'anthropic', model: 'claude-high-think', enableReasoning: true, reasoningBudget: 1024, apiKey: 'test' },
      [{ role: 'user', content: 'test' }]
    );

    assert.strictEqual(payloads[0].max_tokens, 8192);
    assert.strictEqual(payloads[1].max_tokens, 12288);
    assert.strictEqual(payloads[2].max_tokens, 16384);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('completeChat - Anthropic reads output_tokens_details.thinking_tokens and ignores empty thinking blocks', async () => {
  const { completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  let callIndex = 0;

  global.fetch = async () => {
    callIndex++;
    if (callIndex === 1) {
      return {
        ok: true,
        json: async () => ({
          content: [
            { type: 'thinking', thinking: '', signature: 'sig-1' },
            { type: 'text', text: '4' }
          ],
          usage: {
            input_tokens: 100,
            output_tokens: 250,
            output_tokens_details: { thinking_tokens: 199 }
          }
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        content: [
          { type: 'thinking', thinking: 'Brief summary.' },
          { type: 'text', text: '5' }
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 60,
          thinking_tokens: 30
        }
      })
    };
  };

  try {
    const first = await completeChat(
      { provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'test' },
      [{ role: 'user', content: 'test' }]
    );
    assert.strictEqual(first.text, '4');
    assert.strictEqual(first.reasoning, '');
    assert.strictEqual(first.tokenUsage.reasoningTokens, 199);

    const second = await completeChat(
      { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', apiKey: 'test' },
      [{ role: 'user', content: 'test' }]
    );
    assert.strictEqual(second.text, '5');
    assert.strictEqual(second.reasoning, 'Brief summary.');
    assert.strictEqual(second.tokenUsage.reasoningTokens, 30);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('completeChat - Anthropic uses adaptive thinking for Claude 4.6+/5.x and enabled budget_tokens for earlier models', async () => {
  const { completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const payloads = {};

  global.fetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    payloads[payload.model] = payload;
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: '4' }],
        usage: { input_tokens: 10, output_tokens: 5 }
      })
    };
  };

  try {
    for (const model of [
      'claude-haiku-5-5',
      'claude-sonnet-5-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-3-7-sonnet-20250219'
    ]) {
      await completeChat(
        {
          provider: 'anthropic',
          model,
          enableReasoning: true,
          reasoningBudget: 1024,
          reasoningEffort: 'high',
          apiKey: 'test'
        },
        [{ role: 'user', content: 'test' }]
      );
    }

    for (const adaptiveModel of ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-sonnet-4-6']) {
      assert.deepStrictEqual(payloads[adaptiveModel].thinking, { type: 'adaptive', display: 'summarized' });
      assert.deepStrictEqual(payloads[adaptiveModel].output_config, { effort: 'high' });
    }

    for (const legacyModel of ['claude-haiku-4-5-20251001', 'claude-3-7-sonnet-20250219']) {
      assert.deepStrictEqual(payloads[legacyModel].thinking, { type: 'enabled', budget_tokens: 1024 });
      assert.strictEqual(payloads[legacyModel].output_config, undefined);
    }
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('fetchAvailableModels - caches Anthropic thinking and effort capabilities and downgrades unsupported xhigh', async () => {
  const { fetchAvailableModels, completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const payloads = {};

  global.fetch = async (url, options) => {
    if (String(url).endsWith('/models')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              id: 'claude-cap-adaptive',
              max_tokens: 64000,
              capabilities: {
                thinking: { types: { enabled: { supported: false }, adaptive: { supported: true } } },
                effort: {
                  supported: true,
                  low: { supported: true },
                  medium: { supported: true },
                  high: { supported: true },
                  xhigh: { supported: false },
                  max: { supported: true }
                }
              }
            },
            {
              id: 'claude-cap-enabled',
              max_tokens: 32000,
              capabilities: {
                thinking: { types: { enabled: { supported: true }, adaptive: { supported: false } } },
                effort: { supported: false }
              }
            }
          ]
        })
      };
    }
    const payload = JSON.parse(options.body);
    payloads[payload.model] = payload;
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: '4' }],
        usage: { input_tokens: 10, output_tokens: 5 }
      })
    };
  };

  try {
    await fetchAvailableModels('anthropic', 'https://api.anthropic.com/v1', 'test');
    await completeChat(
      {
        provider: 'anthropic',
        model: 'claude-cap-adaptive',
        enableReasoning: true,
        reasoningEffort: 'xhigh',
        apiKey: 'test'
      },
      [{ role: 'user', content: 'test' }]
    );
    await completeChat(
      {
        provider: 'anthropic',
        model: 'claude-cap-enabled',
        enableReasoning: true,
        reasoningBudget: 1024,
        reasoningEffort: 'high',
        apiKey: 'test'
      },
      [{ role: 'user', content: 'test' }]
    );

    assert.deepStrictEqual(payloads['claude-cap-adaptive'].thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepStrictEqual(payloads['claude-cap-adaptive'].output_config, { effort: 'high' });
    assert.deepStrictEqual(payloads['claude-cap-enabled'].thinking, { type: 'enabled', budget_tokens: 1024 });
    assert.strictEqual(payloads['claude-cap-enabled'].output_config, undefined);
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});

test('completeChat - Anthropic retries once with adaptive thinking on 400 enabled-not-supported and caches mode', async () => {
  const { completeChat, clearAnthropicModelLimitsCache } = require('../api_client.js');
  const originalFetch = global.fetch;
  const attempts = [];

  global.fetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    attempts.push({ thinking: payload.thinking, output_config: payload.output_config });
    if (payload.thinking?.type === 'enabled') {
      return {
        ok: false,
        status: 400,
        headers: new Map(),
        json: async () => ({
          error: {
            message: '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.'
          }
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'thinking', thinking: 'Adaptive summary' }, { type: 'text', text: '5' }],
        usage: { input_tokens: 12, output_tokens: 20, output_tokens_details: { thinking_tokens: 15 } }
      })
    };
  };

  try {
    const config = {
      provider: 'anthropic',
      model: 'claude-custom-adaptive',
      enableReasoning: true,
      reasoningBudget: 1024,
      reasoningEffort: 'low',
      apiKey: 'test'
    };
    const first = await completeChat(config, [{ role: 'user', content: 'test' }]);
    assert.strictEqual(first.text, '5');
    assert.strictEqual(first.reasoning, 'Adaptive summary');
    assert.strictEqual(first.tokenUsage.reasoningTokens, 15);
    assert.strictEqual(attempts.length, 2);
    assert.deepStrictEqual(attempts[0].thinking, { type: 'enabled', budget_tokens: 1024 });
    assert.deepStrictEqual(attempts[1].thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepStrictEqual(attempts[1].output_config, { effort: 'low' });

    await completeChat(config, [{ role: 'user', content: 'test 2' }]);
    assert.strictEqual(attempts.length, 3);
    assert.deepStrictEqual(attempts[2].thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepStrictEqual(attempts[2].output_config, { effort: 'low' });
  } finally {
    global.fetch = originalFetch;
    clearAnthropicModelLimitsCache();
  }
});
