import { Protocol } from './gateway.js';

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: Protocol;
  baseUrl: string;
  models: string[];
  docsUrl?: string;
  note?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'openai', label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4.1', 'gpt-4o', 'gpt-4o-mini'] },
  { id: 'anthropic', label: 'Anthropic Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'] },
  { id: 'deepseek', label: 'DeepSeek 深度求索', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'moonshot', label: 'Moonshot Kimi', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k2-0905-preview', 'moonshot-v1-128k'] },
  { id: 'qwen', label: '通义千问（阿里云百炼）', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen3-coder-plus', 'qwen-max', 'qwen-plus'] },
  { id: 'zhipu', label: '智谱 GLM', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4.7', 'glm-4.6', 'glm-4-flash'] },
  { id: 'minimax', label: 'MiniMax', protocol: 'openai', baseUrl: 'https://api.minimaxi.com/v1', models: ['MiniMax-M2.1', 'MiniMax-M2'] },
  { id: 'siliconflow', label: 'SiliconFlow 硅基流动', protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', models: ['Qwen/Qwen2.5-Coder-32B-Instruct', 'deepseek-ai/DeepSeek-V3'] },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', models: ['anthropic/claude-sonnet-4.5', 'openai/gpt-4o', 'deepseek/deepseek-chat'] },
  { id: 'groq', label: 'Groq', protocol: 'openai', baseUrl: 'https://api.groq.com/openai/v1', models: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b'] },
  { id: 'mistral', label: 'Mistral AI', protocol: 'openai', baseUrl: 'https://api.mistral.ai/v1', models: ['mistral-large-latest', 'codestral-latest'] },
  { id: 'gemini', label: 'Google Gemini（兼容接口）', protocol: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { id: 'xai', label: 'xAI Grok', protocol: 'openai', baseUrl: 'https://api.x.ai/v1', models: ['grok-4', 'grok-3'] },
  { id: 'ollama', label: 'Ollama（本地模型）', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: ['qwen2.5-coder:7b', 'llama3.1'] },
  { id: 'custom-openai', label: '自定义 OpenAI 兼容服务', protocol: 'openai', baseUrl: '', models: [] },
  { id: 'octopus-ai', label: 'Octopus AI（章鱼终端额度）', protocol: 'openai', baseUrl: 'https://octoterm.si/v1/ai/v1', models: [], note: '需先登录 Octopus 账号，可在云主机页一键接入自动续期令牌' },
];

export function listPresets(): ProviderPreset[] {
  return PROVIDER_PRESETS;
}
