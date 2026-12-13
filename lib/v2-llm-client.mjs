import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateObject } from 'ai';
import { pinnedModelFetch, normalizeModelEndpoint } from './v2-model-gateway.mjs';

export async function generateCandidate(config, { name, schema, system, prompt }, { generate = generateObject, transport } = {}) {
  const signal = AbortSignal.timeout(Math.min(config.timeoutMs, 5000));
  let failure;
  try {
    const baseURL = normalizeModelEndpoint(config.endpoint);
    const provider = createOpenAICompatible({
      name, baseURL, apiKey: config.apiKey,
      fetch: pinnedModelFetch(baseURL, transport, (status, code) => {
        failure = code || (status >= 300 ? 'HTTP_' + status : 'SCHEMA_INVALID');
      }),
    });
    const request = generate({
      model: provider.chatModel(config.model), output: 'no-schema', abortSignal: signal, maxRetries: 0,
      system: system + '\nReturn exactly one JSON object.', prompt: JSON.stringify(prompt),
    });
    const result = await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      request.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
    return { record: schema.parse(result.object), status: 'OK' };
  } catch (error) {
    const reason = failure || (error?.name === 'ZodError' ? 'SCHEMA_INVALID' : 'NETWORK_ERROR');
    return { record: null, status: signal.aborted ? 'TIMEOUT' : reason };
  }
}

export function logModelRun(db, user, projectId, mode, model, status) {
  const success = status === 'OK';
  db.prepare(`INSERT INTO llm_run(request_id,user_id,project_id,mode,model_version,prompt_version,parse_source,fallback_reason,status)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(), user.id, projectId, mode, model, `v2-${mode}-1`,
      success ? 'model' : 'fallback', success ? null : status, success ? 'parsed' : 'failed');
}
