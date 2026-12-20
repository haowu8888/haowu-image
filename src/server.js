import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { loadConfig } from './config.js';
import { openDatabase } from './db/connection.js';
import { migrate } from './db/migrate.js';
import { createApp } from './app.js';

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = openDatabase(config.databasePath);
migrate(db);

const app = createApp({ db, config });
const server = http.createServer((req, res) => app.handle(req, res));
// 高于 OpenResty/Nginx 默认 60s keepalive_timeout，避免长连接提前断开引发偶发卡顿/重试
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
// 上传参考图可能慢，单个请求给 2 分钟
server.requestTimeout = 120_000;
server.listen(config.port, config.host, () => {
  console.log(`${config.siteName} listening on ${config.host}:${config.port} (${config.appOrigin})${config.pass ? '' : '，未接通行证：本地钱包'}`);
  app.start();
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  app.stop();
  // 生成中的任务下次启动会重新排队，不用等
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
