#!/usr/bin/env node
/** 往插件的通知发件箱写一条通知：node scripts/notify.mjs --text "..." [--image /abs.png] [--session id] [--chat id] */

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : '';
};

const text = valueOf('--text');
const imagePath = valueOf('--image');
if (text.trim() === '' && imagePath === '') {
  console.error('用法：node scripts/notify.mjs --text "..." [--image /abs/path.png] [--session <id>] [--chat <chat_id>]');
  process.exit(2);
}

const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const dir = join(home, 'lark-copilot', 'notify-outbox');
await mkdir(dir, { recursive: true });
const item = {
  text,
  imagePath,
  sessionId: valueOf('--session') || process.env.DSH_SESSION_ID || '',
  chatId: valueOf('--chat'),
  createdAt: new Date().toISOString(),
};
const file = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}.json`);
await writeFile(file, `${JSON.stringify(item, null, 2)}\n`, 'utf8');
console.log(file);
