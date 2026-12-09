// 语音会话 API（3.0 T03/T04）。
// 会话开始/结束、文本分段提交（ASR 输出）、回读、确认、状态查询、结构化查账。
// 服务端只接收「已转写文本」并做出站脱敏；原音频在客户端/自有 ASR 处理，不上送。
import { db, json, body, currentUser, fail } from "@/lib/api.mjs";
import {
  startVoiceSession, submitVoiceSegment, voiceReadback, voiceConfirm,
  endVoiceSession, voiceSessionStatus, asrStatus, ttsStatus,
} from "@/lib/voice.mjs";
import { transcribeAudio } from "@/lib/asr.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const d = db();
  const user = currentUser(req);
  if (!user) return json({ error: "UNAUTHORIZED" }, 401);
  let b = {};
  try {
    // 真实语音：原始音频字节 → 本机 ASR 转写 → 只回文本（后续 segment 再做文字脱敏）。
    const ct = req.headers.get("content-type") || "";
    if (ct.startsWith("audio/") || ct.startsWith("application/octet-stream")) {
      const audio = Buffer.from(await req.arrayBuffer());
      const r = await transcribeAudio(d, audio, ct);
      return json(r);
    }
    b = await body(req);
    switch (b.action) {
      case "start": return json(startVoiceSession(d, user, b.input || {}));
      case "segment": return json(await submitVoiceSegment(d, user, b.input || {}));
      case "readback": return json(voiceReadback(d, user, b.input || {}));
      case "confirm": return json(voiceConfirm(d, user, b.input || {}));
      case "end": return json(endVoiceSession(d, user, b.input || {}));
      case "status": return json(voiceSessionStatus(d, user, b.input || {}));
      case "asr_status": return json(asrStatus(d));
      case "tts_status": return json(ttsStatus(d));
      default: return json({ error: "BAD_ACTION" }, 400);
    }
  } catch (err) { return fail(err, req, user, "voice:" + (b.action || "?")); }
}

export async function GET() { return json({ error: "NOT_FOUND" }, 404); }