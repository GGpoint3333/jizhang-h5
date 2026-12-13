import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';
import ipaddr from 'ipaddr.js';

const INVALID = 'INVALID_ENDPOINT';
const MAX_REPLY_BYTES = 256 * 1024;
const excludedV4 = ['192.0.0.0/24', '192.88.99.0/24'].map(ipaddr.parseCIDR);
const excludedV6 = ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'].map(ipaddr.parseCIDR);
const globalV6 = ipaddr.parseCIDR('2000::/3');
const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, '');

export function modelError(code) {
  return Object.assign(new Error(code), { code });
}

export function isPublicAddress(value) {
  if (!isIP(value) || value.includes('%')) return false;
  const ip = ipaddr.parse(value);
  if (ip.kind() === 'ipv6' && ip.isIPv4MappedAddress()) return isPublicAddress(ip.toIPv4Address().toString());
  if (ip.range() !== 'unicast') return false;
  if (ip.kind() === 'ipv4') return !excludedV4.some((range) => ip.match(range));
  return ip.match(globalV6) && !excludedV6.some((range) => ip.match(range));
}

export function normalizeModelEndpoint(raw) {
  let url;
  try {
    if (typeof raw !== 'string' || !/^https:\/\//i.test(raw) || /[\\\s]/u.test(raw)) throw modelError(INVALID);
    url = new URL(raw);
  } catch {
    throw modelError(INVALID);
  }
  const host = hostOf(url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || /[?#]/u.test(raw) || !host || host.endsWith('.')) throw modelError(INVALID);
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw modelError(INVALID);
  } else if (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/u.test(host)) {
    throw modelError(INVALID);
  }
  return url.origin + url.pathname.replace(/\/+$/u, '');
}

function abortable(job, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function resolveModelEndpoint(endpoint, signal, resolve = lookup) {
  const url = new URL(normalizeModelEndpoint(endpoint));
  const host = hostOf(url);
  const family = isIP(host);
  const found = family ? [{ address: host, family }]
    : await abortable(resolve(host, { all: true, verbatim: true }), signal);
  if (!found.length || found.some(({ address, family: kind }) => !isPublicAddress(address) || kind !== isIP(address))) {
    throw modelError(INVALID);
  }
  return found;
}

// Only fixed codes leave this boundary. Never forward a provider message, URL or request.
function diagnosticCode(status, raw = '') {
  if (status === 401) return 'HTTP_401_AUTH';
  if ((status === 400 || status === 404) && /model[_ -]?(?:not[_ -]?found|does not exist|not exist|invalid)|invalid[_ -]?model/i.test(raw)) {
    return 'HTTP_' + status + '_MODEL_NOT_FOUND';
  }
  return 'HTTP_' + status;
}

export function pinnedModelFetch(endpoint, { resolve = lookup, connect = request } = {}, report = () => {}) {
  const base = normalizeModelEndpoint(endpoint);
  const exactURL = base + '/chat/completions';
  const host = hostOf(new URL(base));
  return async (input, init) => {
    const outgoing = new Request(input, init);
    if (outgoing.url !== exactURL || outgoing.method !== 'POST') throw modelError(INVALID);
    const signal = outgoing.signal;
    const [ip] = await resolveModelEndpoint(base, signal, resolve);
    let body = await outgoing.text();
    if (host === 'api.deepseek.com') {
      body = JSON.stringify({ ...JSON.parse(body), thinking: { type: 'disabled' } });
    }
    signal.throwIfAborted();
    const headers = Object.fromEntries(outgoing.headers);
    delete headers.host;
    delete headers['content-length'];
    headers['accept-encoding'] = 'identity';
    return new Promise((resolveReply, rejectReply) => {
      const req = connect(exactURL, {
        method: 'POST',
        headers,
        signal,
        agent: false,
        family: ip.family,
        autoSelectFamily: false,
        lookup(hostname, options, cb) {
          if (hostname !== host) return cb(modelError(INVALID));
          return options?.all ? cb(null, [ip]) : cb(null, ip.address, ip.family);
        },
      }, (res) => {
        const status = res.statusCode;
        if (Number.isInteger(status)) report(status, status >= 400 ? diagnosticCode(status) : null);
        if (!status || status < 200 || (status >= 300 && status < 400) || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
          res.destroy();
          rejectReply(modelError('MODEL_TEST_FAILED'));
          return;
        }
        let size = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_REPLY_BYTES) {
            res.destroy(modelError('MODEL_TEST_FAILED'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', rejectReply);
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          if (status >= 400) {
            report(status, diagnosticCode(status, bytes.toString('utf8')));
            rejectReply(modelError('MODEL_TEST_FAILED'));
          } else if (status === 204 || status === 205) {
            rejectReply(modelError('MODEL_TEST_FAILED'));
          } else {
            resolveReply(new Response(bytes, { status, headers: { 'content-type': 'application/json' } }));
          }
        });
      });
      req.on('error', rejectReply);
      req.end(body);
    });
  };
}

export async function checkModelGateway({ endpoint, model, apiKey, timeoutMs }, transport) {
  const controller = AbortSignal.timeout(Math.min(timeoutMs, 5000));
  let httpStatus = null;
  let failure = null;
  const provider = createOpenAICompatible({
    name: 'jizhang-model-check', baseURL: endpoint, apiKey,
    fetch: pinnedModelFetch(endpoint, transport, (status, code) => { httpStatus = status; failure = code; }),
  });
  const started = performance.now();
  try {
    const reply = await abortable(generateText({
      model: provider.chatModel(model), prompt: 'Reply with OK.',
      maxOutputTokens: 8, maxRetries: 0, abortSignal: controller,
    }), controller);
    if (!/^OK[.!。]?$/iu.test(reply.text.trim())) throw modelError('MODEL_TEST_FAILED');
    return { ok: true, httpStatus, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    const fail = (code, reason) => Object.assign(modelError(code), {
      diagnostic: { ok: false, httpStatus, reason, latencyMs: Math.round(performance.now() - started) },
    });
    if (controller.aborted) throw fail('MODEL_TEST_TIMEOUT', 'TIMEOUT');
    // SDK 错误可嵌套 URL、密钥头或对端任意内容，边界只返回固定错误码。
    let cause = error;
    for (let i = 0; cause && i < 5; i++, cause = cause.cause) {
      if (cause.code === INVALID) throw fail(INVALID, INVALID);
    }
    throw fail('MODEL_TEST_FAILED', failure || (httpStatus == null ? 'NETWORK_ERROR'
      : httpStatus >= 300 ? diagnosticCode(httpStatus) : 'SCHEMA_INVALID'));
  }
}
