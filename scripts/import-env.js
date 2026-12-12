// 把 article 流水线的生图配置（IMAGE_API_BASE/KEY/MODEL，_2 _3… 为备用组）导入 providers 表。
// 用法：node scripts/import-env.js <env 文件> [--chat=<组号>:<模型>]
//   --chat=5:gpt-6.1-sol 表示用第 5 组的地址和密钥做提示词优化的文本模型
// 已存在同地址的接口会跳过；只导入，不删除
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { createProviders } from '../src/features/providers.js';
import { createSettings } from '../src/features/settings.js';

const [file, ...flags] = process.argv.slice(2);
if (!file) {
  console.error('用法：node scripts/import-env.js <env 文件> [--chat=<组号>:<模型>]');
  process.exit(1);
}
const conf = {};
for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
  if (line.includes('=') && !line.trimStart().startsWith('#')) {
    const i = line.indexOf('=');
    conf[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"|"$/g, '');
  }
}

const config = loadConfig();
const db = openDatabase(config.databasePath);
migrate(db);
const providers = createProviders(db);
const settings = createSettings(db);
const existing = new Set(db.prepare('SELECT base_url FROM providers').all().map((p) => p.base_url));
const groups = {};
for (let n = 1; n < 10; n += 1) {
  const sfx = n === 1 ? '' : `_${n}`;
  const baseUrl = conf[`IMAGE_API_BASE${sfx}`]?.replace(/\/+$/, '');
  const apiKey = conf[`IMAGE_API_KEY${sfx}`];
  if (!baseUrl || !apiKey) continue;
  groups[n] = { baseUrl, apiKey };
  if (existing.has(baseUrl)) {
    console.log(`跳过第 ${n} 组 ${baseUrl}（已存在）`);
    continue;
  }
  const models = conf[`IMAGE_MODEL${sfx}`] || conf.IMAGE_MODEL || '';
  providers.create({ name: new URL(baseUrl).host, baseUrl, apiKey, models, sort: n }, null);
  console.log(`导入第 ${n} 组 ${baseUrl}（${models}）`);
}
const chatFlag = flags.find((f) => f.startsWith('--chat='));
if (chatFlag) {
  const [n, model] = chatFlag.slice(7).split(':');
  const g = groups[Number(n)];
  if (!g || !model) throw new Error(`--chat 参数不对：没有第 ${n} 组或没写模型`);
  settings.update({ chat: { baseUrl: g.baseUrl, apiKey: g.apiKey, model } }, null);
  console.log(`文本模型：${g.baseUrl} ${model}`);
}
db.close();
