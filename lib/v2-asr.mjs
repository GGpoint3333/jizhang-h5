// v2 音频仅发送到显式配置的本机 FunASR HTTP 适配器；未经配置则保留文字回退。
const error=code=>Object.assign(new Error(code),{code});
export function localAsrUrl() {
  const raw=process.env.JIZHANG_V2_FUNASR_URL;
  if(!raw) return null;
  let url;try {url=new URL(raw)}catch{throw error('ASR_CONFIG')}
  if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password)
    throw error('ASR_CONFIG');
  return url.href;
}
export async function transcribeV2(audio,contentType,{fetcher=fetch}={}) {
  const endpoint=localAsrUrl();if(!endpoint)throw error('ASR_UNAVAILABLE');
  if(!/^audio\/(webm|wav|ogg|mp4)(?:;|$)/i.test(contentType)||!audio?.length||audio.length>8*1024*1024)throw error('BAD_INPUT');
  const start=Date.now();
  try {
    const r=await fetcher(endpoint,{method:'POST',headers:{'content-type':contentType},body:audio,signal:AbortSignal.timeout(30000)});
    if(!r.ok)throw error('ASR_FAILED');
    const data=await r.json();
    if(typeof data.text!=='string'||!data.text.trim()||data.text.length>4000)throw error('ASR_FAILED');
    return {text:data.text.trim(),provider:'local-funasr',latencyMs:Date.now()-start};
  }catch(e){throw error(e.code||'ASR_FAILED')}
}
