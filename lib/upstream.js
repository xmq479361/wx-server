const { log, logError } = require('./logger');

const UPSTREAM_TIMEOUT_MS = 55000;
const MAX_TOKENS = 2048;
const UPSTREAM_ERROR_SSE =
  'data: {"choices":[{"delta":{"content":""},"finish_reason":"upstream_error"}]}\n\n';

function getUpstreamConfig() {
  const url = process.env.UPSTREAM_URL;
  const apiKey = process.env.UPSTREAM_API_KEY;
  const model = process.env.UPSTREAM_MODEL || 'gpt-4o-mini';
  if (!url || !apiKey) {
    return null;
  }
  return { url, apiKey, model };
}

function combineSignals(signals) {
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      onAbort();
      break;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

/**
 * Qwen / ModelScope reasoning models often stream into delta.reasoning_content
 * first, with delta.content empty until the final answer. Prefer content, then
 * fall back to reasoning_content so the UI is not blank.
 */
function extractDeltaContent(payload) {
  try {
    const json = JSON.parse(payload);
    const choice = json.choices && json.choices[0];
    const delta = choice && choice.delta;
    if (!delta || typeof delta !== 'object') return '';
    if (typeof delta.content === 'string' && delta.content) return delta.content;
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      return delta.reasoning_content;
    }
    return '';
  } catch {
    return '';
  }
}

function processSseLines(state, onDone) {
  const lines = state.lineBuf.split('\n');
  state.lineBuf = lines.pop() || '';
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.startsWith('data:')) continue;
    const payload = line.replace(/^data:\s?/, '').trim();
    if (payload === '[DONE]') {
      state.sawDone = true;
      if (typeof onDone === 'function') onDone();
      continue;
    }
    const delta = extractDeltaContent(payload);
    if (delta) state.assistantText += delta;
  }
}

function flushSseLineBuf(state, onDone) {
  const line = state.lineBuf.replace(/\r$/, '');
  state.lineBuf = '';
  if (!line.startsWith('data:')) return;
  const payload = line.replace(/^data:\s?/, '').trim();
  if (payload === '[DONE]') {
    state.sawDone = true;
    if (typeof onDone === 'function') onDone();
    return;
  }
  const delta = extractDeltaContent(payload);
  if (delta) state.assistantText += delta;
}

function abortReasons(clientSignal, timeoutSignal) {
  const timedOut = Boolean(timeoutSignal && timeoutSignal.aborted);
  const clientClosed = Boolean(clientSignal && clientSignal.aborted);
  return { timedOut, clientClosed };
}

/**
 * Handshake upstream, then stream SSE body via callbacks.
 * Invokes onReady only after a successful HTTP handshake (before first chunk).
 *
 * @returns {Promise<{
 *   ok: boolean,
 *   assistantText?: string,
 *   sawDone?: boolean,
 *   incomplete?: boolean,
 *   clientClosed?: boolean,
 *   timedOut?: boolean,
 *   upstreamFailed?: boolean,
 * }>}
 */
async function streamUpstream({
  messages,
  signal: clientSignal,
  requestId,
  onReady,
  onChunk,
  onDone,
  onUpstreamError,
}) {
  const config = getUpstreamConfig();
  if (!config) {
    logError({
      requestId,
      code: 'UPSTREAM_UNAVAILABLE',
      reason: 'missing_config',
    });
    return { ok: false, upstreamFailed: true };
  }

  const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  const combined = clientSignal
    ? combineSignals([clientSignal, timeoutSignal])
    : timeoutSignal;

  let response;
  try {
    log('upstream_started', {
      requestId,
      upstreamModel: config.model,
      timeoutMs: UPSTREAM_TIMEOUT_MS,
    });
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify((() => {
        const payload = {
          model: config.model,
          messages,
          stream: true,
          max_tokens: MAX_TOKENS,
        };
        // Default false so answer lands in delta.content (not only reasoning).
        // Set UPSTREAM_ENABLE_THINKING=1 for Qwen reasoning_content streams.
        const think = String(process.env.UPSTREAM_ENABLE_THINKING || '0')
          .trim()
          .toLowerCase();
        if (think === '1' || think === 'true') {
          payload.enable_thinking = true;
        } else {
          payload.enable_thinking = false;
        }
        return payload;
      })()),
      signal: combined,
    });
  } catch (err) {
    const { timedOut, clientClosed } = abortReasons(clientSignal, timeoutSignal);
    // Pure client abort before headers: no 502 (caller returns quietly).
    if (clientClosed && !timedOut) {
      return { ok: false, clientClosed: true };
    }
    if (timedOut) {
      logError({
        requestId,
        code: 'UPSTREAM_UNAVAILABLE',
        reason: 'timeout',
        stack: err && err.stack,
      });
      return { ok: false, timedOut: true, clientClosed };
    }
    logError({
      requestId,
      code: 'UPSTREAM_UNAVAILABLE',
      stack: err && err.stack,
    });
    return { ok: false, upstreamFailed: true, clientClosed };
  }

  if (!response.ok || !response.body) {
    logError({
      requestId,
      code: 'UPSTREAM_UNAVAILABLE',
      status: response.status,
    });
    return { ok: false, upstreamFailed: true };
  }

  if (typeof onReady === 'function') {
    onReady();
  }

  const state = { assistantText: '', sawDone: false, lineBuf: '' };
  const decoder = new TextDecoder('utf-8');
  let incomplete = false;
  let timedOut = false;
  let clientClosed = false;
  let upstreamFailed = false;
  let wroteUpstreamError = false;

  const emitUpstreamError = () => {
    if (wroteUpstreamError) return;
    wroteUpstreamError = true;
    if (typeof onUpstreamError === 'function') {
      onUpstreamError(UPSTREAM_ERROR_SSE);
    }
  };

  try {
    for await (const chunk of response.body) {
      ({ timedOut, clientClosed } = abortReasons(clientSignal, timeoutSignal));
      if (combined.aborted) {
        incomplete = true;
        // Timeout / non-client fail after headers → upstream_error event.
        if (timedOut || !clientClosed) {
          upstreamFailed = !timedOut;
          emitUpstreamError();
        }
        break;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (typeof onChunk === 'function') {
        onChunk(buf);
      }
      state.lineBuf += decoder.decode(buf, { stream: true });
      processSseLines(state, onDone);
    }
    state.lineBuf += decoder.decode();
    flushSseLineBuf(state, onDone);

    ({ timedOut, clientClosed } = abortReasons(clientSignal, timeoutSignal));
    if (combined.aborted && !state.sawDone) {
      incomplete = true;
      if (timedOut || !clientClosed) {
        upstreamFailed = !timedOut;
        emitUpstreamError();
      }
    }
  } catch (err) {
    ({ timedOut, clientClosed } = abortReasons(clientSignal, timeoutSignal));
    incomplete = true;
    if (clientClosed && !timedOut) {
      // Client-only close: do not pretend success with upstream_error.
    } else if (timedOut) {
      emitUpstreamError();
    } else {
      upstreamFailed = true;
      logError({
        requestId,
        code: 'UPSTREAM_STREAM_ERROR',
        stack: err && err.stack,
      });
      emitUpstreamError();
    }
  }

  ({ timedOut, clientClosed } = abortReasons(clientSignal, timeoutSignal));

  return {
    ok: true,
    assistantText: state.assistantText,
    sawDone: state.sawDone,
    incomplete:
      incomplete ||
      Boolean((timedOut || clientClosed || upstreamFailed) && !state.sawDone),
    clientClosed,
    timedOut,
    upstreamFailed,
  };
}

module.exports = {
  streamUpstream,
  UPSTREAM_TIMEOUT_MS,
  UPSTREAM_ERROR_SSE,
  getUpstreamConfig,
  extractDeltaContent,
};
