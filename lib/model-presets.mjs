// 常用大模型预设：选择即自动配好网关地址/模型 id/密钥环境变量名。
// 只提供 OpenAI 兼容聊天端点；密钥不写入数据库，只从服务器环境变量按 api_key_ref 读取。
export const MODEL_PRESETS = [
  { id: "deepseek", name: "DeepSeek（深度求索）", endpoint: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-v4-flash", apiKeyRef: "DEEPSEEK_API_KEY", protocol: "openai", thinkingOff: true, note: "国内直连、性价比高，推荐" },
  { id: "qwen", name: "通义千问（阿里云）", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", model: "qwen-plus", apiKeyRef: "DASHSCOPE_API_KEY", protocol: "openai", thinkingOff: false, note: "阿里云百炼 OpenAI 兼容模式" },
  { id: "glm", name: "智谱 GLM（BigModel）", endpoint: "https://open.bigmodel.cn/api/paas/v4/chat/completions", model: "glm-4-plus", apiKeyRef: "ZHIPU_API_KEY", protocol: "openai", thinkingOff: false, note: "智谱开放平台" },
  { id: "kimi", name: "Kimi（月之暗面）", endpoint: "https://api.moonshot.cn/v1/chat/completions", model: "moonshot-v1-8k", apiKeyRef: "MOONSHOT_API_KEY", protocol: "openai", thinkingOff: false, note: "月之暗面 Moonshot" },
  { id: "custom", name: "自定义（自建/兼容网关）", endpoint: "", model: "", apiKeyRef: "", protocol: "openai", thinkingOff: false, note: "填任意 OpenAI 兼容端点；自建适配器也支持" },
];

export function getPreset(id) {
  return MODEL_PRESETS.find((p) => p.id === id) || null;
}
