/**
 * Multi-Provider API Client for Axioma LLM Evaluation
 * Supports: OpenAI, Anthropic, Google Gemini, xAI, Ollama Cloud, and custom OpenAI-compatible endpoints
 * Handles custom Base URL, temperature, seed, reasoning/thinking token budget, system prompt,
 * live model fetching, automatic transient-error retry logic, and robust internal thinking block extraction.
 */

(function (exports) {
  'use strict';

  const PROVIDER_DEFAULTS = {
    openai: {
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "",
      requiresApiKey: true
    },
    anthropic: {
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      defaultModel: "",
      requiresApiKey: true
    },
    gemini: {
      name: "Google Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      defaultModel: "",
      requiresApiKey: true
    },
    xai: {
      name: "xAI (Grok)",
      baseUrl: "https://api.xai.com/v1",
      defaultModel: "",
      requiresApiKey: true
    },
    ollama_cloud: {
      name: "Ollama Cloud API",
      baseUrl: "https://ollama.lslachciak.workers.dev/v1",
      defaultModel: "",
      requiresApiKey: true
    },
    custom: {
      name: "Custom OpenAI-Compatible Endpoint",
      baseUrl: "http://localhost:11434/v1",
      defaultModel: "",
      requiresApiKey: false
    }
  };

  const ANTHROPIC_DEFAULT_MAX_TOKENS = 8192;
  const ANTHROPIC_LEGACY_CLAUDE3_MAX_TOKENS = 4096;
  const ANTHROPIC_NON_STREAMING_MAX_TOKENS_CAP = 16384;
  const ANTHROPIC_MIN_REASONING_TEXT_HEADROOM = 1024;
  const ANTHROPIC_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const anthropicModelMaxTokensCache = new Map();
  const anthropicModelCapabilitiesCache = new Map();

  function normalizeAnthropicBaseUrl(baseUrl) {
    return (baseUrl || PROVIDER_DEFAULTS.anthropic.baseUrl).replace(/\/+$/, "");
  }

  function anthropicModelCacheKey(baseUrl, modelId) {
    return `${normalizeAnthropicBaseUrl(baseUrl)}::${String(modelId || "").trim()}`;
  }

  function cacheAnthropicModelCapabilities(cacheKey, capabilities) {
    if (!capabilities || typeof capabilities !== 'object') return;
    const thinkingTypes = capabilities.thinking?.types;
    const effort = capabilities.effort;
    const entry = {};

    if (typeof thinkingTypes?.enabled?.supported === 'boolean') {
      entry.supportsEnabledThinking = thinkingTypes.enabled.supported;
    }
    if (typeof thinkingTypes?.adaptive?.supported === 'boolean') {
      entry.supportsAdaptiveThinking = thinkingTypes.adaptive.supported;
    }
    if (typeof effort?.supported === 'boolean') {
      entry.supportsEffort = effort.supported;
    }
    if (effort && typeof effort === 'object') {
      const supportedEfforts = ANTHROPIC_EFFORT_LEVELS.filter(level => effort[level]?.supported === true);
      if (supportedEfforts.length > 0) {
        entry.supportedEfforts = supportedEfforts;
      }
    }

    if (Object.keys(entry).length > 0) {
      anthropicModelCapabilitiesCache.set(cacheKey, entry);
    }
  }

  function cacheAnthropicModelLimits(baseUrl, models) {
    if (!Array.isArray(models)) return;
    for (const m of models) {
      if (!m || typeof m !== 'object') continue;
      const id = (typeof m.id === 'string' ? m.id : (typeof m.name === 'string' ? m.name : '')).trim();
      if (!id) continue;
      const cacheKey = anthropicModelCacheKey(baseUrl, id);
      const limit = Number(m.max_tokens ?? m.max_output_tokens ?? m.output_token_limit);
      if (Number.isInteger(limit) && limit > 0) {
        anthropicModelMaxTokensCache.set(cacheKey, limit);
      }
      if (m.capabilities && typeof m.capabilities === 'object') {
        cacheAnthropicModelCapabilities(cacheKey, m.capabilities);
      }
    }
  }

  function clearAnthropicModelLimitsCache() {
    anthropicModelMaxTokensCache.clear();
    anthropicModelCapabilitiesCache.clear();
  }

  function isAdaptiveAnthropicModelId(modelId) {
    const id = String(modelId || "").trim();
    return /^claude-(?:sonnet|opus)-4-6\b/i.test(id)
      || /^claude-[a-z0-9-]+-4-(?:[7-9]|\d{2,})\b/i.test(id)
      || /^claude-(?:[a-z]+-)+(?:[5-9]|\d{2,})(?:[-.]|$)/i.test(id);
  }

  function resolveAnthropicThinkingMode(modelId, baseUrl) {
    const caps = anthropicModelCapabilitiesCache.get(anthropicModelCacheKey(baseUrl, modelId));
    if (caps?.supportsAdaptiveThinking === true) return 'adaptive';
    if (caps?.supportsEnabledThinking === true && caps?.supportsAdaptiveThinking === false) return 'enabled';
    return isAdaptiveAnthropicModelId(modelId) ? 'adaptive' : 'enabled';
  }

  function resolveAnthropicEffort(reasoningEffort, caps) {
    if (caps && caps.supportsEffort === false) return null;
    const requested = typeof reasoningEffort === 'string' && ANTHROPIC_EFFORT_LEVELS.includes(reasoningEffort.toLowerCase())
      ? reasoningEffort.toLowerCase()
      : 'medium';
    if (Array.isArray(caps?.supportedEfforts) && caps.supportedEfforts.length > 0 && !caps.supportedEfforts.includes(requested)) {
      if ((requested === 'xhigh' || requested === 'max') && caps.supportedEfforts.includes('high')) {
        return 'high';
      }
      return caps.supportedEfforts.includes('medium') ? 'medium' : caps.supportedEfforts[0];
    }
    return requested;
  }

  function applyAnthropicThinkingConfig(payload, mode, budgetTokens, reasoningEffort, caps) {
    if (mode === 'adaptive') {
      payload.thinking = {
        type: "adaptive",
        display: "summarized"
      };
      const effort = resolveAnthropicEffort(reasoningEffort, caps);
      if (effort) {
        payload.output_config = { effort };
      } else {
        delete payload.output_config;
      }
    } else {
      payload.thinking = {
        type: "enabled",
        budget_tokens: budgetTokens
      };
      delete payload.output_config;
    }
  }

  function isLegacyClaude3Model(modelId) {
    return /^claude-3-(?:haiku|sonnet|opus)(?:-\d{8}|-latest)?$/i.test(String(modelId || "").trim());
  }

  function hasExplicitMaxTokens(config) {
    return config.maxTokens !== undefined
      && config.maxTokens !== null
      && config.maxTokens !== ''
      && Number.isFinite(Number(config.maxTokens))
      && Number(config.maxTokens) > 0;
  }

  function resolveAnthropicMaxTokens(config, baseUrl) {
    const modelId = config.model || PROVIDER_DEFAULTS.anthropic.defaultModel || "claude-3-5-sonnet-20241022";
    const enableReasoning = config.enableReasoning === true;
    const budgetTokens = (enableReasoning && config.reasoningBudget && Number(config.reasoningBudget) > 0)
      ? Math.floor(Number(config.reasoningBudget))
      : 1024;

    if (hasExplicitMaxTokens(config)) {
      const explicitMax = Math.floor(Number(config.maxTokens));
      return enableReasoning ? Math.max(explicitMax, budgetTokens + ANTHROPIC_MIN_REASONING_TEXT_HEADROOM) : explicitMax;
    }

    const cachedLimit = anthropicModelMaxTokensCache.get(anthropicModelCacheKey(baseUrl, modelId)) || null;
    const modelLimit = cachedLimit || (isLegacyClaude3Model(modelId) ? ANTHROPIC_LEGACY_CLAUDE3_MAX_TOKENS : null);

    if (!enableReasoning) {
      return modelLimit !== null
        ? Math.min(modelLimit, ANTHROPIC_NON_STREAMING_MAX_TOKENS_CAP)
        : ANTHROPIC_DEFAULT_MAX_TOKENS;
    }

    if (modelLimit !== null) {
      if (modelLimit <= budgetTokens) {
        return budgetTokens + ANTHROPIC_MIN_REASONING_TEXT_HEADROOM;
      }
      return Math.min(modelLimit, Math.max(ANTHROPIC_NON_STREAMING_MAX_TOKENS_CAP, budgetTokens + 2048));
    }

    return Math.max(
      ANTHROPIC_DEFAULT_MAX_TOKENS,
      Math.min(budgetTokens + 4096, ANTHROPIC_NON_STREAMING_MAX_TOKENS_CAP),
      budgetTokens + 2048
    );
  }

  function parseAnthropicMaxTokensFallback(errorText, attemptedMaxTokens) {
    if (typeof errorText !== 'string' || !/max_tokens/i.test(errorText)) {
      return null;
    }

    const patterns = [
      /max_tokens\b[^0-9]*\d+\s*>\s*(\d+)/i,
      /maximum(?:\s+allowed)?(?:\s+number\s+of)?(?:\s+output)?\s+tokens[^0-9]+(\d+)/i,
      /(\d+)\s+is\s+the\s+maximum(?:\s+allowed)?(?:\s+number\s+of)?(?:\s+output)?\s+tokens/i
    ];

    for (const pattern of patterns) {
      const match = errorText.match(pattern);
      if (match) {
        const limit = parseInt(match[1], 10);
        if (Number.isInteger(limit) && limit > 0 && limit < attemptedMaxTokens) {
          return limit;
        }
      }
    }

    if (/(?:maximum|exceed|too\s+large|less\s+than|at\s+most|<=)/i.test(errorText)
      && attemptedMaxTokens > ANTHROPIC_LEGACY_CLAUDE3_MAX_TOKENS) {
      return ANTHROPIC_LEGACY_CLAUDE3_MAX_TOKENS;
    }

    return null;
  }

  /**
   * Helper function to delay execution with cancellation support.
   */
  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Parses retry-after header or error message to extract wait duration in milliseconds.
   */
  function parseRetryDelayMs(errorText, responseHeaders) {
    if (responseHeaders && typeof responseHeaders.get === 'function') {
      const retryHeader = responseHeaders.get("retry-after");
      if (retryHeader) {
        // Try parsing as seconds
        const seconds = parseFloat(retryHeader);
        if (!isNaN(seconds)) return Math.ceil(seconds) * 1000;

        // Try parsing as HTTP Date
        const date = new Date(retryHeader);
        if (!isNaN(date.getTime())) {
          const delayMs = date.getTime() - Date.now();
          if (delayMs > 0) return delayMs;
        }
      }
    }

    if (typeof errorText === 'string') {
      const matchSeconds = errorText.match(/retry\s+(?:in|after)\s+([\d\.]+)\s*s?/i) ||
                           errorText.match(/retry\s+in\s+([\d\.]+)/i) ||
                           errorText.match(/(\d+(?:\.\d+)?)\s*s\b/i);

      if (matchSeconds) {
        const sec = parseFloat(matchSeconds[1]);
        if (!isNaN(sec) && sec > 0) {
          return Math.ceil(sec) * 1000;
        }
      }
    }

    return 5000;
  }

  /**
   * Returns a capped Fibonacci backoff delay. Retry indexes are zero-based,
   * producing 30, 30, 60, 90, 150 seconds and eventually reaching the default
   * maximum of five hours.
   */
  function fibonacciRetryDelayMs(retryIndex, baseDelayMs = 30000, maxDelayMs = 5 * 60 * 60 * 1000) {
    let previous = 1;
    let current = 1;

    for (let index = 0; index < retryIndex; index++) {
      [previous, current] = [current, previous + current];
    }

    return Math.min(previous * baseDelayMs, maxDelayMs);
  }

  /**
   * Returns true for transport failures that are safe to retry. These errors
   * usually do not carry an HTTP status because the response body was cut off
   * or the connection failed before a complete response could be read.
   */
  function isTransientNetworkError(error) {
    if (!error || error.name === 'AbortError') return false;

    const message = String(error.message || error);
    return /content-length header of network response exceeds response body|failed to fetch|fetch failed|networkerror|network request failed|load failed|terminated|incomplete (?:response|body)|unexpected end of (?:json input|data)|body stream/i.test(message);
  }

  async function waitForRetry(waitMs, statusMessage, onStatusUpdate, checkAbort) {
    let remainingMs = Math.max(0, waitMs);

    while (remainingMs > 0) {
      if (checkAbort && checkAbort()) throw new Error("Evaluation cancelled by user.");

      const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
      if (onStatusUpdate) onStatusUpdate(statusMessage(remainingSeconds));

      const intervalMs = Math.min(1000, remainingMs);
      await delay(intervalMs);
      remainingMs -= intervalMs;
    }

    if (checkAbort && checkAbort()) throw new Error("Evaluation cancelled by user.");
  }

  /**
   * Extracts thinking / reasoning traces from response text or structured fields.
   * Supports: <think>, <thought>, <thinking>, <reasoning> XML tags.
   */
  function extractReasoning(rawText, structuredReasoning) {
    let reasoning = structuredReasoning ? String(structuredReasoning).trim() : "";
    let cleanText = rawText ? String(rawText) : "";

    const tagRegex = /<(think|thought|thinking|reasoning)>([\s\S]*?)<\/\1>/gi;
    let match;
    const tagTraces = [];
    let hasTags = false;

    while ((match = tagRegex.exec(cleanText)) !== null) {
      hasTags = true;
      if (match[2] && match[2].trim()) {
        tagTraces.push(match[2].trim());
      }
    }

    if (hasTags) {
      cleanText = cleanText.replace(tagRegex, "").trim();
    }

    if (tagTraces.length > 0) {
      const combinedTagTraces = tagTraces.join("\n\n");
      reasoning = reasoning ? `${reasoning}\n\n${combinedTagTraces}` : combinedTagTraces;
    }

    // Check for unclosed reasoning tags (e.g. truncated responses or streaming)
    const unclosedMatch = cleanText.match(/<(think|thought|thinking|reasoning)>([\s\S]*)$/i);
    if (unclosedMatch) {
      const unclosedContent = unclosedMatch[2].trim();
      if (unclosedContent) {
        reasoning = reasoning ? `${reasoning}\n\n${unclosedContent}` : unclosedContent;
      }
      cleanText = cleanText.substring(0, unclosedMatch.index).trim();
    }

    return {
      text: cleanText.trim(),
      reasoning: reasoning.trim()
    };
  }

  /**
   * Fetches available model IDs from provider endpoint.
   */
  async function fetchAvailableModels(provider, baseUrl, apiKey) {
    const errors = [];
    const recordError = (label, error) => {
      const message = error && error.message ? error.message : String(error);
      const reportedError = new Error(`${label}: ${message}`);
      if (error && error.status !== undefined) reportedError.status = error.status;
      errors.push(reportedError);
      console.warn(label, error);
    };
    const checkResponse = async (response, label) => {
      if (response.ok) return;

      let errorText = '';
      try {
        const errorJson = await response.json();
        errorText = errorJson.error?.message || errorJson.message || JSON.stringify(errorJson);
      } catch (e) {
        errorText = await response.text();
      }

      const error = new Error(`${label} [${response.status}]: ${errorText || response.statusText || 'Request failed'}`);
      error.status = response.status;
      throw error;
    };

    // 1. Google Gemini Native Models endpoint
    if (provider === 'gemini' || (baseUrl && baseUrl.includes("generativelanguage.googleapis.com"))) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent((apiKey || "").trim())}`;
        const res = await fetch(endpoint);
        await checkResponse(res, 'Gemini models API error');
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.models)) {
            return data.models
              .filter(m => m.supportedGenerationMethods && m.supportedGenerationMethods.includes("generateContent"))
              .map(m => m.name.replace(/^models\//, ""));
          }
        }
      } catch (e) {
        recordError('Could not fetch Gemini native models list', e);
      }
    }

    // 2. Ollama Native /api/tags endpoint fallback
    if (provider === 'ollama' || (baseUrl && baseUrl.includes("11434"))) {
      try {
        const ollamaBase = (baseUrl || "http://localhost:11434/v1").replace(/\/v1\/?$/, "").replace(/\/+$/, "");
        const endpoint = `${ollamaBase}/api/tags`;
        const res = await fetch(endpoint);
        await checkResponse(res, 'Ollama models API error');
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.models)) {
            return data.models.map(m => m.name || m.model);
          }
        }
      } catch (e) {
        recordError('Could not fetch Ollama models from /api/tags', e);
      }
    }

    // 3. OpenAI-compatible /models endpoint
    try {
      const cleanBase = (baseUrl || PROVIDER_DEFAULTS[provider]?.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
      const endpoint = `${cleanBase}/models`;
      const headers = {};
      if (provider === 'anthropic') {
        if (apiKey) headers["x-api-key"] = apiKey.trim();
        headers["anthropic-version"] = "2023-06-01";
        headers["anthropic-dangerous-direct-browser-access"] = "true";
      } else {
        if (apiKey) headers["Authorization"] = `Bearer ${apiKey.trim()}`;
      }

      const res = await fetch(endpoint, { headers });
      await checkResponse(res, 'Models API error');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.data)) {
          if (provider === 'anthropic') cacheAnthropicModelLimits(cleanBase, data.data);
          return data.data.map(m => m.id);
        } else if (Array.isArray(data.models)) {
          if (provider === 'anthropic') cacheAnthropicModelLimits(cleanBase, data.models);
          return data.models.map(m => m.id || m.name);
        }
      }
    } catch (e) {
      recordError('Could not fetch models from /models endpoint', e);
    }

    if (errors.length > 0) throw errors[errors.length - 1];
    return [];
  }

  /**
   * Main completion caller with transient-error retry logic.
   */
  async function completeChat(config, messages, onStatusUpdate, checkAbort) {
    const provider = config.provider || 'openai';
    const rateLimitMaxRetries = config.maxRetries ?? 5;
    const temporaryErrorMaxRetries = config.maxRetries ?? 15;
    const maxRetries = Math.max(rateLimitMaxRetries, temporaryErrorMaxRetries);
    const retryBaseDelayMs = config.retryBaseDelayMs ?? 30000;
    const retryMaxDelayMs = config.retryMaxDelayMs ?? 5 * 60 * 60 * 1000;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (provider === 'anthropic') {
          return await callAnthropicAPI(config, messages, config.signal);
        }

        if (provider === 'gemini' || (config.baseUrl && config.baseUrl.includes("generativelanguage.googleapis.com") && !config.baseUrl.includes("/openai"))) {
          return await callGeminiNativeAPI(config, messages, config.signal);
        }

        return await callOpenAICompatibleAPI(config, messages, config.signal);

      } catch (err) {
        const isRateLimit = err.status === 429 || /429|quota|rate limit|too many requests/i.test(err.message);
        const isTemporaryServerError = [502, 503, 504].includes(err.status);
        const isTemporaryNetworkError = isTransientNetworkError(err);
        const retryLimit = (isTemporaryServerError || isTemporaryNetworkError) ? temporaryErrorMaxRetries : rateLimitMaxRetries;

        if ((isRateLimit || isTemporaryServerError || isTemporaryNetworkError) && attempt < retryLimit) {
          const waitMs = isRateLimit
            ? parseRetryDelayMs(err.message, err.responseHeaders)
            : fibonacciRetryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
          const errorLabel = isRateLimit
            ? 'Rate limit (429) hit'
            : isTemporaryServerError
              ? `Temporary provider error (${err.status})`
              : 'Temporary network error';
          const retryLabel = `${attempt + 1}/${retryLimit}`;

          console.warn(`${errorLabel}. Waiting ${Math.max(1, Math.ceil(waitMs / 1000))}s before retry ${retryLabel}...`);
          await waitForRetry(
            waitMs,
            seconds => `${errorLabel}. Waiting ${seconds}s before retry ${retryLabel}...`,
            onStatusUpdate,
            checkAbort
          );
          continue;
        }

        throw err;
      }
    }
  }

  /**
   * Helper for Gemini Native REST API.
   */
  async function callGeminiNativeAPI(config, messages, signal) {
    let userModel = (config.model || "gemini-1.5-flash").replace(/^models\//, "");

    const apiKey = (config.apiKey || "").trim();
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${userModel}:generateContent?key=${encodeURIComponent(apiKey)}`;

    let systemInstructionText = config.systemPrompt || "";
    const contents = [];

    for (const msg of messages) {
      if (msg.role === "system") {
        systemInstructionText = systemInstructionText ? `${systemInstructionText}\n${msg.content}` : msg.content;
      } else {
        const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
        contents.push({
          role: role,
          parts: [{ text: msg.content }]
        });
      }
    }

    const payload = { contents: contents };

    if (systemInstructionText) {
      payload.systemInstruction = { parts: [{ text: systemInstructionText }] };
    }

    const generationConfig = {};
    if (config.temperature !== undefined && config.temperature !== '' && typeof config.temperature === 'number' && !isNaN(config.temperature)) {
      generationConfig.temperature = config.temperature;
    }

    if (config.enableReasoning === true) {
      const budget = Number(config.reasoningBudget);
      generationConfig.thinkingConfig = { includeThoughts: true };
      const isGemini3 = config.model && config.model.includes('gemini-3');
      if (isGemini3) {
        generationConfig.thinkingConfig.thinkingLevel = config.reasoningEffort || 'medium';
      } else {
        const budget = Number(config.reasoningBudget);
        generationConfig.thinkingConfig.thinkingBudget = (!isNaN(budget) && budget !== 0) ? budget : 1024;
      }
    }

    if (Object.keys(generationConfig).length > 0) {
      payload.generationConfig = generationConfig;
    }

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      let errorText = "";
      try {
        const errJson = await response.json();
        errorText = errJson.error?.message || errJson.message || JSON.stringify(errJson);
      } catch (e) {
        errorText = await response.text();
      }

      const err = new Error(`Gemini API Error [${response.status}]: ${errorText}`);
      err.status = response.status;
      err.responseHeaders = response.headers;
      throw err;
    }

    const data = await response.json();
    const candidate = data.candidates && data.candidates[0];
    const parts = candidate?.content?.parts || [];

    let text = "";
    let structuredReasoning = "";

    for (const part of parts) {
      if (part.thought && part.text) {
        structuredReasoning += part.text + "\n";
      } else if (part.text) {
        text += part.text;
      }
    }

    const extracted = extractReasoning(text, structuredReasoning);

    const usage = data.usageMetadata || {};
    const promptTokens = usage.promptTokenCount || 0;
    const completionTokens = usage.candidatesTokenCount || 0;
    const reasoningTokens = usage.thoughtsTokenCount || usage.candidatesTokenDetails?.find(d => d.modality === "THOUGHT")?.tokenCount || 0;
    const totalTokens = usage.totalTokenCount || (promptTokens + completionTokens);

    const actualModel = data.modelVersion || config.model || "";
    const systemFingerprint = null;

    return {
      text: extracted.text,
      reasoning: extracted.reasoning,
      actualModel: actualModel,
      systemFingerprint: systemFingerprint,
      tokenUsage: {
        promptTokens,
        completionTokens,
        reasoningTokens,
        totalTokens
      }
    };
  }

  /**
   * Helper for OpenAI and OpenAI-compatible endpoints.
   */
  async function callOpenAICompatibleAPI(config, messages, signal) {
    const baseUrl = (config.baseUrl || PROVIDER_DEFAULTS[config.provider]?.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const endpoint = `${baseUrl}/chat/completions`;

    const headers = { "Content-Type": "application/json" };
    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey.trim()}`;
    }

    const payload = {
      model: config.model || PROVIDER_DEFAULTS[config.provider]?.defaultModel || "gpt-4o-mini",
      messages: []
    };

    if (config.systemPrompt) {
      payload.messages.push({ role: "system", content: config.systemPrompt });
    }

    payload.messages.push(...messages);

    if (config.temperature !== undefined && config.temperature !== '' && typeof config.temperature === 'number' && !isNaN(config.temperature)) {
      payload.temperature = config.temperature;
    }

    if (typeof config.seed === 'number' && !isNaN(config.seed)) {
      payload.seed = config.seed;
    }

    if (config.enableReasoning === true) {
      if (config.reasoningBudget && Number(config.reasoningBudget) > 0) {
        payload.max_completion_tokens = Number(config.reasoningBudget);
      }
      if (config.reasoningEffort && ['low', 'medium', 'high'].includes(config.reasoningEffort)) {
        payload.reasoning_effort = config.reasoningEffort;
      }
      if (config.provider === 'gemini' || (config.baseUrl && config.baseUrl.includes("generativelanguage.googleapis.com"))) {
        const budget = Number(config.reasoningBudget) || 1024;
        const isGemini3 = config.model && config.model.includes('gemini-3');
        payload.thinking_config = { include_thoughts: true };
        if (isGemini3) {
          payload.thinking_config.thinking_level = config.reasoningEffort || 'medium';
        } else {
          payload.thinking_config.thinking_budget = Number(config.reasoningBudget) || 1024;
        }
        payload.extra_body = {
          thinking_config: payload.thinking_config
        };
      }
    }

    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers,
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      let errorText = "";
      try {
        const errJson = await response.json();
        errorText = errJson.error?.message || errJson.message || JSON.stringify(errJson);
      } catch (e) {
        errorText = await response.text();
      }



      const err = new Error(`API Error [${response.status}]: ${errorText}`);
      err.status = response.status;
      err.responseHeaders = response.headers;
      throw err;
    }

    const data = await response.json();
    const choice = data.choices && data.choices[0];
    const message = choice?.message || {};

    let text = message.content || "";
    let structuredReasoning = message.reasoning_content || choice?.reasoning || message.thinking || choice?.thinking || message.thought || choice?.thought || "";

    const extracted = extractReasoning(text, structuredReasoning);

    const usage = data.usage || {};
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens || usage.reasoning_tokens || 0;
    const totalTokens = usage.total_tokens || (promptTokens + completionTokens);

    const actualModel = data.model || config.model || "";
    const systemFingerprint = data.system_fingerprint || null;

    return {
      text: extracted.text,
      reasoning: extracted.reasoning,
      actualModel: actualModel,
      systemFingerprint: systemFingerprint,
      tokenUsage: {
        promptTokens,
        completionTokens,
        reasoningTokens,
        totalTokens
      }
    };
  }

  /**
   * Helper for Anthropic API endpoint.
   */
  async function callAnthropicAPI(config, messages, signal) {
    const baseUrl = (config.baseUrl || PROVIDER_DEFAULTS.anthropic.baseUrl).replace(/\/+$/, "");
    const endpoint = `${baseUrl}/messages`;

    const headers = {
      "Content-Type": "application/json",
      "x-api-key": (config.apiKey || "").trim(),
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true"
    };

    let systemText = config.systemPrompt || "";
    const anthropicMessages = [];

    for (const msg of messages) {
      if (msg.role === "system") {
        systemText = systemText ? `${systemText}\n${msg.content}` : msg.content;
      } else {
        anthropicMessages.push({
          role: msg.role === "assistant" ? "assistant" : "user",
          content: msg.content
        });
      }
    }

    const budgetTokens = (config.enableReasoning === true && config.reasoningBudget && Number(config.reasoningBudget) > 0)
      ? Math.floor(Number(config.reasoningBudget))
      : 1024;
    // Anthropic API strictly requires max_tokens > budget_tokens when thinking is enabled
    const maxTokens = resolveAnthropicMaxTokens(config, baseUrl);

    const payload = {
      model: config.model || PROVIDER_DEFAULTS.anthropic.defaultModel || "claude-3-5-sonnet-20241022",
      max_tokens: maxTokens,
      messages: anthropicMessages
    };

    if (systemText) {
      payload.system = systemText;
    }

    if (config.temperature !== undefined && config.temperature !== '' && typeof config.temperature === 'number' && !isNaN(config.temperature)) {
      if (config.enableReasoning !== true) {
        payload.temperature = config.temperature;
      }
    }

    const cacheKey = anthropicModelCacheKey(baseUrl, payload.model);
    if (config.enableReasoning === true) {
      const thinkingMode = resolveAnthropicThinkingMode(payload.model, baseUrl);
      const caps = anthropicModelCapabilitiesCache.get(cacheKey);
      applyAnthropicThinkingConfig(payload, thinkingMode, budgetTokens, config.reasoningEffort, caps);
    }

    const readAnthropicErrorText = async (res) => {
      try {
        const errJson = await res.json();
        return errJson.error?.message || errJson.message || JSON.stringify(errJson);
      } catch (e) {
        return await res.text();
      }
    };

    const throwIfAborted = () => {
      if (signal && signal.aborted) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
    };

    let response = await fetch(endpoint, {
      method: "POST",
      headers: headers,
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      const errorText = await readAnthropicErrorText(response);
      let shouldRetry = false;

      if (response.status === 400) {
        const caps = anthropicModelCapabilitiesCache.get(cacheKey);
        // Case A: Thinking-mode mismatch when reasoning is enabled
        if (config.enableReasoning === true
          && payload.thinking?.type === 'enabled'
          && /thinking\.type\.enabled.*not\s+supported|use\s+"?thinking\.type\.adaptive"?/i.test(errorText)) {
          const updatedCaps = {
            ...(caps || {}),
            supportsEnabledThinking: false,
            supportsAdaptiveThinking: true,
            supportsEffort: caps?.supportsEffort ?? true
          };
          anthropicModelCapabilitiesCache.set(cacheKey, updatedCaps);
          applyAnthropicThinkingConfig(payload, 'adaptive', budgetTokens, config.reasoningEffort, updatedCaps);
          shouldRetry = true;
        } else if (config.enableReasoning === true
          && payload.thinking?.type === 'adaptive'
          && /thinking\.type\.adaptive.*not\s+supported/i.test(errorText)) {
          const updatedCaps = {
            ...(caps || {}),
            supportsAdaptiveThinking: false,
            supportsEnabledThinking: true,
            supportsEffort: false
          };
          anthropicModelCapabilitiesCache.set(cacheKey, updatedCaps);
          applyAnthropicThinkingConfig(payload, 'enabled', budgetTokens, config.reasoningEffort, updatedCaps);
          payload.max_tokens = Math.max(payload.max_tokens, budgetTokens + ANTHROPIC_MIN_REASONING_TEXT_HEADROOM);
          shouldRetry = true;
        } else if (!hasExplicitMaxTokens(config)) {
          // Case B: Existing max_tokens fallback
          const fallbackMax = parseAnthropicMaxTokensFallback(errorText, payload.max_tokens);
          if (fallbackMax && (payload.thinking?.type !== 'enabled' || fallbackMax > budgetTokens)) {
            anthropicModelMaxTokensCache.set(cacheKey, fallbackMax);
            payload.max_tokens = fallbackMax;
            shouldRetry = true;
          }
        }
      }

      if (shouldRetry) {
        throwIfAborted();
        response = await fetch(endpoint, {
          method: "POST",
          headers: headers,
          body: JSON.stringify(payload),
          signal
        });
        if (!response.ok) {
          const retryErrorText = await readAnthropicErrorText(response);
          const retryErr = new Error(`Anthropic API Error [${response.status}]: ${retryErrorText}`);
          retryErr.status = response.status;
          retryErr.responseHeaders = response.headers;
          throw retryErr;
        }
      } else {
        const err = new Error(`Anthropic API Error [${response.status}]: ${errorText}`);
        err.status = response.status;
        err.responseHeaders = response.headers;
        throw err;
      }
    }

    const data = await response.json();
    let text = "";
    let reasoning = "";

    if (Array.isArray(data.content)) {
      for (const block of data.content) {
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
          reasoning += block.thinking + "\n";
        } else if (block.type === "text") {
          text += block.text;
        }
      }
    }

    const extracted = extractReasoning(text, reasoning);

    const usage = data.usage || {};
    const promptTokens = usage.input_tokens || 0;
    const completionTokens = usage.output_tokens || 0;
    const reasoningTokens = usage.output_tokens_details?.thinking_tokens ?? usage.thinking_tokens ?? 0;

    const actualModel = data.model || config.model || "";
    const systemFingerprint = null;

    return {
      text: extracted.text,
      reasoning: extracted.reasoning,
      actualModel: actualModel,
      systemFingerprint: systemFingerprint,
      tokenUsage: {
        promptTokens,
        completionTokens,
        reasoningTokens,
        totalTokens: promptTokens + completionTokens
      }
    };
  }

  exports.PROVIDER_DEFAULTS = PROVIDER_DEFAULTS;
  exports.extractReasoning = extractReasoning;
  exports.fetchAvailableModels = fetchAvailableModels;
  exports.completeChat = completeChat;
  exports.parseRetryDelayMs = parseRetryDelayMs;
  exports.fibonacciRetryDelayMs = fibonacciRetryDelayMs;
  exports.isTransientNetworkError = isTransientNetworkError;
  exports.delay = delay;
  exports.resolveAnthropicMaxTokens = resolveAnthropicMaxTokens;
  exports.clearAnthropicModelLimitsCache = clearAnthropicModelLimitsCache;
})(typeof exports !== 'undefined' ? exports : (window.ApiClient = {}));
