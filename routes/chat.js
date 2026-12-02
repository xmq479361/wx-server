const { sendError } = require('../lib/errors');
const { validateChatBody } = require('../lib/validate');
const { resolveOpenId } = require('../lib/identity');
const { log, logError } = require('../lib/logger');
const { streamUpstream, UPSTREAM_ERROR_SSE } = require('../lib/upstream');
const { loadRecentMessages, saveTurn } = require('../lib/history');
const { claimRequestId } = require('../lib/dedup');
const { checkAndConsumeQuota } = require('../lib/quota');
const { isCloudDbEnabled } = require('../lib/cloud-init');
const { getSystemPromptMessage } = require('../lib/system-prompt');

function writeSseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': keep-alive\n\n');
}

function ensureUpstreamErrorAndDone(res) {
  if (res.writableEnded) return;
  res.write(UPSTREAM_ERROR_SSE);
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * Persist turn after stream ends. Never throws to caller / client.
 */
async function persistTurn({
  openid,
  requestId,
  userMessage,
  assistantMessage,
  incomplete,
}) {
  if (!isCloudDbEnabled()) {
    log('history_saved', {
      requestId,
      saved: false,
      incomplete: Boolean(incomplete),
      skipped: true,
    });
    return;
  }
  try {
    await saveTurn({
      openid,
      requestId,
      userMessage,
      assistantMessage,
      incomplete,
    });
    log('history_saved', {
      requestId,
      saved: true,
      incomplete: Boolean(incomplete),
    });
  } catch (err) {
    log('history_saved', {
      requestId,
      saved: false,
      incomplete: Boolean(incomplete),
    });
    logError({
      requestId,
      code: 'HISTORY_SAVE_FAILED',
      stack: err && err.stack,
    });
  }
}

async function postChat(req, res) {
  const validated = validateChatBody(req.body);
  if (!validated.ok) {
    sendError(res, 400, 'INVALID_REQUEST', validated.message);
    return;
  }

  const identity = resolveOpenId(req);
  const openid = identity.openid;
  if (!openid) {
    sendError(res, 401, 'UNAUTHORIZED', '请先登录');
    return;
  }

  const { message, requestId, history: requestHistory } = validated.value;

  // History priority: non-empty request history wins; else DB.
  // Bare SCF often has no wx-server-sdk auth key (-501007): skip or soft-fail DB.
  const cloudDb = isCloudDbEnabled();
  let history = requestHistory;
  if (!history.length && cloudDb) {
    try {
      history = await loadRecentMessages(openid, 10);
    } catch (err) {
      logError({
        requestId,
        code: 'HISTORY_LOAD_FAILED',
        stack: err && err.stack,
      });
      history = [];
    }
  }

  let claim = { claimed: true, degraded: !cloudDb };
  if (cloudDb) {
    try {
      claim = await claimRequestId(openid, requestId);
    } catch (err) {
      logError({
        requestId,
        code: 'DEDUP_CLAIM_FAILED',
        stack: err && err.stack,
      });
      claim = { claimed: true, degraded: true };
    }
  }
  if (!claim.claimed) {
    sendError(res, 409, 'DUPLICATE_REQUEST', '请求已处理，请勿重复提交');
    return;
  }

  let quota = { ok: true, degraded: !cloudDb };
  if (cloudDb) {
    try {
      quota = await checkAndConsumeQuota(openid);
    } catch (err) {
      logError({
        requestId,
        code: 'QUOTA_CHECK_FAILED',
        stack: err && err.stack,
      });
      quota = { ok: true, degraded: true };
    }
  }
  if (!quota.ok) {
    log('rate_limited', { openid, rule: quota.rule });
    sendError(res, 429, 'RATE_LIMITED', '请求过于频繁，请稍后重试');
    return;
  }

  const messages = [
    getSystemPromptMessage(),
    ...history,
    { role: 'user', content: message },
  ];

  log('request_received', {
    openid,
    requestId,
    messageLength: message.length,
    historyRounds: Math.floor(history.length / 2),
  });

  const abortController = new AbortController();
  // Do NOT abort on res 'close' immediately after writeHead — SCF / proxies can
  // emit spurious close while SSE is still flowing. Abort only on socket destroy
  // after we have started streaming, and never after we mark local finish.
  const startedAt = Date.now();
  let headersWritten = false;
  let localFinished = false;
  let totalChunks = 0;
  let upstreamErrorWritten = false;
  let firstChunkAt = 0;

  const onSocketClose = () => {
    if (localFinished || res.writableEnded || res.writableFinished) return;
    if (!headersWritten) return;
    log('stream_aborted', {
      requestId,
      reason: 'socket_close',
      partialChars: 0,
      totalChunks,
      durationMs: Date.now() - startedAt,
    });
    abortController.abort();
  };

  try {
    const result = await streamUpstream({
      messages,
      signal: abortController.signal,
      requestId,
      onReady() {
        writeSseHeaders(res);
        headersWritten = true;
        if (typeof res.flushHeaders === 'function') {
          res.flushHeaders();
        }
        // Attach late to avoid false abort around header flush.
        if (res.socket) {
          res.socket.once('close', onSocketClose);
        }
        log('sse_headers_written', {
          requestId,
          durationMs: Date.now() - startedAt,
        });
      },
      onChunk(chunk) {
        totalChunks += 1;
        if (!firstChunkAt) {
          firstChunkAt = Date.now();
          log('upstream_first_chunk', {
            requestId,
            durationMs: firstChunkAt - startedAt,
            bytes: chunk && chunk.length,
          });
        }
        const ok = res.write(chunk);
        if (!ok && res.socket) {
          // backpressure — wait briefly for drain without blocking forever
        }
      },
      onDone() {},
      onUpstreamError(sseLine) {
        if (headersWritten && !res.writableEnded) {
          res.write(sseLine || UPSTREAM_ERROR_SSE);
          upstreamErrorWritten = true;
        }
      },
    });

    // Handshake failed (before SSE headers).
    if (!result.ok) {
      // Pure client abort only — do not send 502 into a closed/abandoned socket path.
      if (result.clientClosed && !result.timedOut && !result.upstreamFailed) {
        log('stream_aborted', {
          requestId,
          reason: 'client_close_before_headers',
          partialChars: 0,
        });
        return;
      }
      // Timeout / upstream fail before headers: abort event + JSON 502.
      log('stream_aborted', {
        requestId,
        reason: result.timedOut ? 'timeout' : 'upstream_failed',
        partialChars: 0,
      });
      sendError(res, 502, 'UPSTREAM_UNAVAILABLE', '上游服务暂不可用，请稍后重试');
      return;
    }

    const assistantText = result.assistantText || '';

    // Post-header: pure client close — end without saveTurn.
    if (
      result.clientClosed &&
      !result.timedOut &&
      !result.upstreamFailed
    ) {
      log('stream_aborted', {
        requestId,
        reason: 'client_close',
        partialChars: assistantText.length,
        totalChunks,
        durationMs: Date.now() - startedAt,
      });
      localFinished = true;
      if (headersWritten && !res.writableEnded) {
        res.end();
      }
      return;
    }

    // Post-header: timeout or upstream interrupt → upstream_error + save incomplete.
    if (result.timedOut || result.upstreamFailed) {
      log('stream_aborted', {
        requestId,
        reason: result.timedOut ? 'timeout' : 'upstream_failed',
        partialChars: assistantText.length,
        totalChunks,
        durationMs: Date.now() - startedAt,
      });
      if (headersWritten && !res.writableEnded) {
        if (!upstreamErrorWritten) {
          res.write(UPSTREAM_ERROR_SSE);
        }
        res.write('data: [DONE]\n\n');
        localFinished = true;
        res.end();
      }
      await persistTurn({
        openid,
        requestId,
        userMessage: message,
        assistantMessage: assistantText,
        incomplete: true,
      });
      return;
    }

    // Happy path: ensure [DONE], end, then save complete turn.
    if (headersWritten && !result.sawDone && !res.writableEnded) {
      res.write('data: [DONE]\n\n');
    }

    localFinished = true;
    if (headersWritten && !res.writableEnded) {
      res.end();
    }

    log('stream_completed', {
      requestId,
      totalChunks,
      assistantChars: assistantText.length,
      durationMs: Date.now() - startedAt,
      firstChunkMs: firstChunkAt ? firstChunkAt - startedAt : null,
      sawDone: Boolean(result.sawDone),
      clientClosed: Boolean(result.clientClosed),
    });

    await persistTurn({
      openid,
      requestId,
      userMessage: message,
      assistantMessage: assistantText,
      incomplete: false,
    });

    return { assistantText, incomplete: false, requestId, openid };
  } catch (err) {
    logError({
      requestId,
      code: 'INTERNAL_ERROR',
      stack: err && err.stack,
    });
    if (!headersWritten) {
      sendError(res, 500, 'INTERNAL_ERROR', '服务内部错误');
      return;
    }
    ensureUpstreamErrorAndDone(res);
    await persistTurn({
      openid,
      requestId,
      userMessage: message,
      assistantMessage: '',
      incomplete: true,
    });
  } finally {
    localFinished = true;
    if (res.socket) {
      res.socket.removeListener('close', onSocketClose);
    }
  }
}

module.exports = { postChat };
