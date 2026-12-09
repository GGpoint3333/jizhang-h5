// 自有受控 ASR 桥（3.0 真实语音闭环）。
// 原音频只在服务器本机转写（127.0.0.1 sherpa-onnx 服务），不出机器、不落盘、不外发；
// 转写文本返回后由上层再做姓名脱敏，业务模型只接触脱敏后文字。
// voice_config.asr_endpoint 未启用时明确返回 ASR_UNAVAILABLE，绝不冒充语音。
export function asrConfig(db) {
  const c = db.prepare("SELECT * FROM voice_config WHERE id=1").get();
  if (!c) return c;
  if (!c.asr_endpoint && c.asr_host && c.asr_port) {
    c.asr_endpoint = `http://${c.asr_host}:${c.asr_port}/transcribe`;
  }
  return c;
}

function asrErr(code) { const e = new Error(code); e.code = code; return e; }

export function asrStatus(db) {
  const c = asrConfig(db);
  if (!c || !c.enabled || !c.provider || !c.asr_endpoint) {
    return { ok: false, reason: "ASR_UNAVAILABLE", message: "语音识别服务未配置：请先在主管理侧配置受控/端侧转写服务，或改用文字输入。" };
  }
  if (c.provider === "mock") return { ok: true, provider: "mock", message: "隔离环境模拟转写（仅测试，不视为完整语音交付）" };
  return { ok: true, provider: c.provider, endpoint: c.asr_endpoint, message: "受控语音识别已就绪（本机离线识别，音频不出机器）" };
}

// 播报可用性：回读文本返回给客户端，由本地语音合成播报（不落服务器）。
// 客户端必须核验 SpeechSynthesisVoice.localService=true，避免含姓名的回读文本流向外地默认音色。
export function ttsStatus(db) {
  return { ok: true, provider: "client-local-tts", message: "回读文本返回给客户端本地语音合成播报；请在客户端核验 localService=true，勿用远程音色。" };
}

// 把一段原始音频字节（webm/opus/wav/m4a 等，ffmpeg 可解码即可）转发给本机 ASR，返回转写文本。
export async function transcribeAudio(db, audioBytes, contentType) {
  const c = asrConfig(db);
  if (!c || !c.enabled || !c.provider || !c.asr_endpoint) throw asrErr("ASR_UNAVAILABLE");
  if (!audioBytes || audioBytes.length === 0) throw asrErr("BAD_INPUT");
  const t0 = Date.now();
  try {
    const resp = await fetch(c.asr_endpoint, {
      method: "POST",
      headers: { "content-type": contentType || "application/octet-stream" },
      body: audioBytes,
      signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) throw asrErr("ASR_FAILED");
    const data = await resp.json();
    return { ok: true, text: String(data.text || "").trim(), latencyMs: Date.now() - t0, provider: c.provider };
  } catch (e) {
    throw asrErr(e?.code || "ASR_FAILED");
  }
}