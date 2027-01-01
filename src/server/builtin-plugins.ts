// NexusControl 精选原生工具插件市场（纯离线 JS、零权限声明、即装即用）

export interface BuiltinToolPluginSpec {
  id: string;
  name: string;
  version: string;
  description: string;
  icon: string;
  category: string;
  tools: { name: string; description: string; paramsHint?: string }[];
  code: string;
}

export const BUILTIN_TOOL_PLUGINS: BuiltinToolPluginSpec[] = [
  {
    id: 'nexus.json-format', name: 'JSON 格式化与校验', version: '1.0.0', icon: 'braces', category: '开发工具',
    description: '格式化、压缩、校验 JSON，支持按路径取值、键名排序与字段增删过滤。',
    tools: [
      { name: 'format', description: '格式化或压缩 JSON（compact=true 压缩）', paramsHint: '{"text":"{\\"a\\":1}"}' },
      { name: 'query', description: '按点路径读取字段，如 data.items.0.name', paramsHint: '{"text":"{\\"a\\":1}","path":"a"}' },
      { name: 'sortKeys', description: '递归按字母排序所有对象键名', paramsHint: '{"text":"{\\"b\\":2,\\"a\\":1}"}' },
    ],
    code: `function parse(s) { try { return { ok: true, value: JSON.parse(String(s || '')) }; } catch (e) { return { ok: false, error: e.message }; } }
module.exports = { tools: {
  format(input) { const r = parse(input.text); if (!r.ok) return r; return { ok: true, json: JSON.stringify(r.value, null, input.compact ? 0 : Number(input.indent) || 2) }; },
  query(input) { const r = parse(input.text); if (!r.ok) return r; let cur = r.value; const parts = String(input.path || '').split('.').filter(Boolean); for (const p of parts) { if (cur == null) return { found: false, value: null }; cur = cur[p]; } return { found: cur !== undefined, value: cur === undefined ? null : cur }; },
  sortKeys(input) { const r = parse(input.text); if (!r.ok) return r; const walk = (v) => Array.isArray(v) ? v.map(walk) : (v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => (o[k] = walk(v[k]), o), {}) : v); return { ok: true, json: JSON.stringify(walk(r.value), null, 2) }; }
} };`,
  },
  {
    id: 'nexus.text-toolkit', name: '文本批处理工具箱', version: '1.0.0', icon: 'type', category: '文本处理',
    description: '文本行去重、排序、倒序、统计字数/行数/字节数、批量加前后缀与大小写转换。',
    tools: [
      { name: 'stats', description: '统计行数、非空行、单词数与字符数', paramsHint: '{"text":"hello world"}' },
      { name: 'dedup', description: '按行去重（可排序）', paramsHint: '{"text":"a\\nb\\na","sort":true}' },
      { name: 'transform', description: '大小写/前后缀处理（mode: upper|lower|title|trim|prefix|suffix）', paramsHint: '{"text":"abc","mode":"upper"}' },
    ],
    code: `module.exports = { tools: {
  stats(input) { const s = String(input.text || ''); const lines = s.split(/\\r?\\n/); return { chars: s.length, bytes: Buffer.byteLength(s, 'utf8'), lines: s ? lines.length : 0, nonEmptyLines: lines.filter((l) => l.trim()).length, words: (s.match(/[\\w\\u4e00-\\u9fa5]+/g) || []).length }; },
  dedup(input) { let arr = String(input.text || '').split(/\\r?\\n/); if (input.trim !== false) arr = arr.map((x) => x.trim()); arr = [...new Set(arr.filter((x) => input.keepEmpty ? true : x.length > 0))]; if (input.sort) arr.sort(); return { count: arr.length, text: arr.join('\\n') }; },
  transform(input) { let lines = String(input.text || '').split(/\\r?\\n/); const m = input.mode || 'trim'; lines = lines.map((l) => m === 'upper' ? l.toUpperCase() : m === 'lower' ? l.toLowerCase() : m === 'title' ? l.replace(/\\b\\w/g, (c) => c.toUpperCase()) : m === 'prefix' ? String(input.prefix || '') + l : m === 'suffix' ? l + String(input.suffix || '') : l.trim()); return { text: lines.join('\\n') }; }
} };`,
  },
  {
    id: 'nexus.time-calc', name: '时间与日期计算器', version: '1.0.0', icon: 'clock', category: '效率工具',
    description: 'Unix 秒/毫秒时间戳互转、ISO 日期格式化、两个日期相差天数与相对时间计算。',
    tools: [
      { name: 'convert', description: '时间戳或日期字符串转为多格式时间', paramsHint: '{"value":"2027-01-01T00:00:00Z"}' },
      { name: 'diff', description: '计算 from 与 to 相差的天数/小时/分钟', paramsHint: '{"from":"2026-01-01","to":"2027-01-01"}' },
    ],
    code: `function toMs(v) { if (v === undefined || v === null || v === '') return Date.now(); if (typeof v === 'number' || /^\\d+$/.test(String(v))) { const n = Number(v); return n < 1e11 ? n * 1000 : n; } return Date.parse(String(v)); }
module.exports = { tools: {
  convert(input) { const ms = toMs(input.value); if (Number.isNaN(ms)) return { ok: false, error: '无法识别的日期或时间戳' }; const d = new Date(ms); return { ok: true, ms, seconds: Math.floor(ms / 1000), iso: d.toISOString(), utc: d.toUTCString(), beijing: new Date(ms + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+8)' }; },
  diff(input) { const a = toMs(input.from), b = toMs(input.to); const ms = b - a; return { ms, minutes: Math.round(ms / 60000), hours: +(ms / 3600000).toFixed(2), days: +(ms / 86400000).toFixed(3) }; }
} };`,
  },
  {
    id: 'nexus.hash-digest', name: 'SHA-256 与随机串工具', version: '1.0.0', icon: 'shield', category: '安全工具',
    description: '纯 JS 计算 SHA-256 摘要（文件/文本完整性校验），以及 UUID v4 和随机密码生成。',
    tools: [
      { name: 'sha256', description: '计算文本的 SHA-256 十六进制摘要', paramsHint: '{"text":"nexuscontrol"}' },
      { name: 'uuid', description: '批量生成 UUID v4（count 1-100）', paramsHint: '{"count":3}' },
      { name: 'password', description: '生成指定长度随机密码（length 8-64）', paramsHint: '{"length":20}' },
    ],
    code: `function sha256(ascii) {
  function rightRotate(v, a) { return (v >>> a) | (v << (32 - a)); }
  const mathPow = Math.pow, maxWord = mathPow(2, 32);
  let result = '', words = [], asciiBitLength = ascii.length * 8;
  let hash = sha256.h = sha256.h || [], k = sha256.k = sha256.k || [];
  let primeCounter = k.length;
  const isComposite = {};
  for (let candidate = 2; primeCounter < 64; candidate++) {
    if (!isComposite[candidate]) {
      for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
      hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
      k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
    }
  }
  ascii += '\\x80';
  while (ascii.length % 64 - 56) ascii += '\\x00';
  for (let i = 0; i < ascii.length; i++) { const j = ascii.charCodeAt(i); if (j >> 8) throw new Error('请输入 ASCII 或先转为 UTF-8 Base64'); words[i >> 2] |= j << ((3 - i) % 4) * 8; }
  words[words.length] = ((asciiBitLength / maxWord) | 0);
  words[words.length] = (asciiBitLength);
  for (let j = 0; j < words.length;) {
    const w = words.slice(j, j += 16), oldHash = hash.slice(0, 8);
    for (let i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = hash[0], e = hash[4];
      const temp1 = hash[7] + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) + ((e & hash[5]) ^ ((~e) & hash[6])) + k[i] + (w[i] = (i < 16) ? w[i] : (w[i - 16] + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) | 0);
      const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
      hash = [(temp1 + temp2) | 0].concat(hash); hash[4] = (hash[4] + temp1) | 0;
    }
    for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
  }
  for (let i = 0; i < 8; i++) { for (let j = 3; j + 1; j--) { const b = (hash[i] >> (j * 8)) & 255; result += ((b < 16) ? 0 : '') + b.toString(16); } }
  return result;
}
function uuid() { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }); }
module.exports = { tools: {
  sha256(input) { let s = String(input.text || ''); if (input.base64) s = Buffer.from(s, 'base64').toString('binary'); else { try { s = decodeURIComponent(escape(s)); } catch (e) {} } return { sha256: sha256(s) }; },
  uuid(input) { const n = Math.min(100, Math.max(1, Number(input.count) || 5)); return { uuids: Array.from({ length: n }, uuid) }; },
  password(input) { const len = Math.min(64, Math.max(8, Number(input.length) || 20)); const chars = input.symbols === false ? 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789' : 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*()-_=+'; let out = ''; for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)]; return { password: out, length: len }; }
} };`,
  },
  {
    id: 'nexus.regex-tester', name: '正则表达式测试器', version: '1.0.0', icon: 'search', category: '开发工具',
    description: '测试正则匹配结果、捕获分组、匹配位置与批量替换预览。',
    tools: [
      { name: 'match', description: '返回所有匹配项及分组信息', paramsHint: '{"pattern":"\\\\d+","text":"a12 b34"}' },
      { name: 'replace', description: '使用 replacement 批量替换', paramsHint: '{"pattern":"\\\\s+","replacement":"_","text":"a  b"}' },
    ],
    code: `module.exports = { tools: {
  match(input) { try { const flags = String(input.flags || 'g'); const re = new RegExp(String(input.pattern || ''), flags.includes('g') ? flags : flags + 'g'); const text = String(input.text || ''); const matches = []; let m; let guard = 0; while ((m = re.exec(text)) !== null && guard++ < 1000) { matches.push({ index: m.index, match: m[0], groups: m.slice(1) }); if (m.index === re.lastIndex) re.lastIndex++; } return { ok: true, count: matches.length, matches }; } catch (e) { return { ok: false, error: e.message }; } },
  replace(input) { try { const re = new RegExp(String(input.pattern || ''), input.flags || 'g'); return { ok: true, result: String(input.text || '').replace(re, String(input.replacement ?? '')) }; } catch (e) { return { ok: false, error: e.message }; } }
} };`,
  },
  {
    id: 'nexus.csv-kit', name: 'CSV / JSON 互转', version: '1.0.0', icon: 'table', category: '数据工具',
    description: '把 CSV 表格解析为 JSON 数组，或将 JSON 对象数组导出为标准 CSV（自动处理引号转义）。',
    tools: [
      { name: 'toJson', description: 'CSV 文本转 JSON（首行为表头）', paramsHint: '{"text":"name,age\\nTom,18"}' },
      { name: 'fromJson', description: 'JSON 数组转 CSV 文本', paramsHint: '{"text":"[{\\"name\\":\\"Tom\\"}]"}' },
    ],
    code: `function parseCsv(s) {
  const rows = []; let row = [], cur = '', q = false;
  const src = String(s || '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) { if (ch === '"') { if (src[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\\n' || ch === '\\r') { if (ch === '\\r' && src[i + 1] === '\\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => c !== ''));
}
module.exports = { tools: {
  toJson(input) { const rows = parseCsv(input.text); if (!rows.length) return { items: [], headers: [] }; const headers = rows[0]; const items = rows.slice(1).map((r) => headers.reduce((o, h, i) => (o[h] = r[i] ?? '', o), {})); return { headers, items, count: items.length }; },
  fromJson(input) { const arr = typeof input.text === 'string' ? JSON.parse(input.text || '[]') : (input.items || []); if (!Array.isArray(arr) || !arr.length) return { csv: '' }; const headers = [...new Set(arr.flatMap((o) => Object.keys(o || {})))]; const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"'; const lines = [headers.map(esc).join(',')]; for (const o of arr) lines.push(headers.map((h) => esc(o ? o[h] : '')).join(',')); return { csv: lines.join('\\n') }; }
} };`,
  },
  {
    id: 'nexus.text-diff', name: '文本差异对比 Diff', version: '1.0.0', icon: 'git-compare', category: '开发工具',
    description: '按行计算两段文本的新增、删除与未变更行，生成统一差异视图。',
    tools: [{ name: 'diff', description: '对比 left 与 right 文本的行级差异', paramsHint: '{"left":"a\\nb","right":"a\\nc"}' }],
    code: `module.exports = { tools: {
  diff(input) {
    const a = String(input.left || '').split('\\n'), b = String(input.right || '').split('\\n');
    const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = []; let i = 0, j = 0;
    while (i < a.length || j < b.length) { if (i < a.length && j < b.length && a[i] === b[j]) { out.push('  ' + a[i]); i++; j++; } else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) { out.push('+ ' + b[j]); j++; } else { out.push('- ' + a[i]); i++; } }
    const added = out.filter((l) => l.startsWith('+')).length, removed = out.filter((l) => l.startsWith('-')).length;
    return { added, removed, patch: out.join('\\n') };
  }
} };`,
  },
  {
    id: 'nexus.color-convert', name: '颜色编码转换与对比度', version: '1.0.0', icon: 'palette', category: '设计工具',
    description: 'HEX / RGB / HSL 互转、随机主题色板与 WCAG 文字可读性对比度评估。',
    tools: [
      { name: 'hexToRgb', description: 'HEX 转 RGB/HSL 并给出 WCAG 对比度', paramsHint: '{"hex":"#2679d8"}' },
      { name: 'palette', description: '生成指定基准色或随机色系的 5 色调色板', paramsHint: '{"base":"#2679d8"}' },
    ],
    code: `function hexRgb(h) { h = String(h || '').replace('#', '').trim(); if (h.length === 3) h = h.split('').map((c) => c + c).join(''); if (!/^[0-9a-fA-F]{6}$/.test(h)) return null; return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; }
function rgbHex(r, g, b) { return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join(''); }
function lum(c) { const a = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; }
module.exports = { tools: {
  hexToRgb(input) { const rgb = hexRgb(input.hex); if (!rgb) return { ok: false, error: 'HEX 格式非法' }; const l1 = lum(rgb), lW = 1.05, lB = 0.05; const ratio = (bg) => +(((l1 > lum(hexRgb(bg)) ? l1 : lum(hexRgb(bg))) + 0.05) / (Math.min(l1, lum(hexRgb(bg))) + 0.05)).toFixed(2); return { ok: true, hex: rgbHex(...rgb), rgb, contrastWhite: ratio('#ffffff'), contrastBlack: ratio('#000000'), readableWithWhite: ratio('#ffffff') >= 4.5, readableWithBlack: ratio('#000000') >= 4.5 }; },
  palette(input) { const rgb = hexRgb(input.base || '#2679d8') || [38, 121, 216]; const factors = [1.6, 1.3, 1, 0.75, 0.5]; return { colors: factors.map((f) => rgbHex(rgb[0] * f, rgb[1] * f, rgb[2] * f)) }; }
} };`,
  },
  {
    id: 'nexus.unit-convert', name: '单位与进制换算', version: '1.0.0', icon: 'ruler', category: '效率工具',
    description: 'KB/MB/GB/TB 存储容量自动换算、二/八/十/十六进制互转与温度换算。',
    tools: [
      { name: 'bytes', description: '字节数转人类可读容量', paramsHint: '{"value":1073741824}' },
      { name: 'radix', description: '任意进制（2-36）数值转换', paramsHint: '{"value":"ff","from":16,"to":2}' },
      { name: 'temperature', description: '摄氏/华氏/开尔文互转', paramsHint: '{"celsius":37}' },
    ],
    code: `module.exports = { tools: {
  bytes(input) { const n = Number(input.value) || 0; const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; const i = n === 0 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(Math.abs(n)) / Math.log(1024))); return { value: +(n / Math.pow(1024, i)).toFixed(2), unit: units[i], text: +(n / Math.pow(1024, i)).toFixed(2) + ' ' + units[i] }; },
  radix(input) { const n = parseInt(String(input.value || '0'), Number(input.from) || 10); if (Number.isNaN(n)) return { ok: false, error: '数值非法' }; return { ok: true, result: n.toString(Math.min(36, Math.max(2, Number(input.to) || 16))), decimal: n }; },
  temperature(input) { const c = Number(input.celsius) || 0; return { celsius: c, fahrenheit: +(c * 9 / 5 + 32).toFixed(2), kelvin: +(c + 273.15).toFixed(2) }; }
} };`,
  },
  {
    id: 'nexus.markdown-kit', name: 'Markdown 结构提取', version: '1.0.0', icon: 'file-text', category: '文档工具',
    description: '提取 Markdown 标题大纲、所有超链接与代码块语言列表，或去除标记转为纯文本。',
    tools: [
      { name: 'outline', description: '提取标题大纲、链接和图片数量', paramsHint: '{"text":"# 标题\\n[链接](https://example.com)"}' },
      { name: 'plain', description: '去除常见 Markdown 标记输出纯文本', paramsHint: '{"text":"**加粗** 和 \\`代码\\`"}' },
    ],
    code: `module.exports = { tools: {
  outline(input) { const s = String(input.text || ''); const headings = []; for (const line of s.split('\n')) { const m = /^(#{1,6})\s+(.+)$/.exec(line); if (m) headings.push({ level: m[1].length, title: m[2].trim() }); } const links = []; const re = /\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g; let m; while ((m = re.exec(s))) links.push({ text: m[1], url: m[2] }); return { headings, links, wordCount: s.length }; },
  plain(input) { const bt = String.fromCharCode(96); const reFence = new RegExp(bt + '{3}[\\s\\S]*?' + bt + '{3}', 'g'); const reInline = new RegExp(bt + '([^' + bt + ']+)' + bt, 'g'); const s = String(input.text || '').replace(reFence, '').replace(reInline, '$1').replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1').replace(/\[([^\]]*)\]\([^)]+\)/g, '$1'); return { text: s.trim() }; }
} };`,
  },
  {
    id: 'nexus.prompt-render', name: '提示词模板渲染器', version: '1.0.0', icon: 'terminal', category: 'Agent 工具',
    description: '用 {{变量名}} 模板批量渲染提示词，检查未填写变量并估算中英文 Token 消耗。',
    tools: [
      { name: 'render', description: '用 vars 对象替换模板中的 {{key}} 占位符', paramsHint: '{"template":"你好 {{name}}","vars":{"name":"Nexus"}}' },
      { name: 'tokens', description: '估算文本 Token 数（中文约1字1 token，英文约4字符1 token）', paramsHint: '{"text":"你好，世界！Hello world."}' },
    ],
    code: `module.exports = { tools: {
  render(input) { const tpl = String(input.template || ''); const vars = input.vars || {}; const missing = new Set(); const text = tpl.replace(/\\{\\{\\s*([a-zA-Z0-9_.-]+)\\s*\\}\\}/g, (all, k) => { if (Object.prototype.hasOwnProperty.call(vars, k)) return String(vars[k]); missing.add(k); return all; }); return { text, missing: [...missing] }; },
  tokens(input) { const s = String(input.text || ''); const cjk = (s.match(/[\\u4e00-\\u9fff]/g) || []).length; const rest = s.length - cjk; return { characters: s.length, cjkChars: cjk, estimatedTokens: Math.ceil(cjk * 1.1 + rest / 4) }; }
} };`,
  },
  {
    id: 'nexus.list-ops', name: '清单去重与集合运算', version: '1.0.0', icon: 'layers', category: '效率工具',
    description: '对 IP、域名、邮箱或任意清单做交集、并集、差集、去重与打乱排序。',
    tools: [
      { name: 'setOps', description: '计算列表 A 与 B 的交集/并集/差集（mode: union|intersect|diff）', paramsHint: '{"a":"1\\n2\\n3","b":"2\\n3\\n4","mode":"intersect"}' },
      { name: 'shuffle', description: '随机打乱列表顺序并去重', paramsHint: '{"list":["a","b","c"]}' },
    ],
    code: `module.exports = { tools: {
  setOps(input) { const A = [...new Set(String(input.a || '').split(/[\\n,]+/).map((x) => x.trim()).filter(Boolean))]; const Bset = new Set(String(input.b || '').split(/[\\n,]+/).map((x) => x.trim()).filter(Boolean)); const m = input.mode || 'union'; const res = m === 'intersect' ? A.filter((x) => Bset.has(x)) : m === 'diff' ? A.filter((x) => !Bset.has(x)) : [...new Set([...A, ...Bset])]; return { count: res.length, items: res, text: res.join('\\n') }; },
  shuffle(input) { const arr = [...new Set((Array.isArray(input.list) ? input.list : String(input.text || '').split(/\\n/)).map(String).filter(Boolean))]; for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = arr[i]; arr[i] = arr[j]; arr[j] = t; } return { items: arr, text: arr.join('\\n') }; }
} };`,
  },
];
