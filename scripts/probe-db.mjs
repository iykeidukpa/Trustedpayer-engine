import { config } from 'dotenv';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

config({ path: resolve('.env') });
const require = createRequire(resolve('apps/server/package.json'));
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
console.log('connecting...');
try {
  const n = await Promise.race([
    db.user.count(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 10s')), 10_000)),
  ]);
  console.log('users', n);
} catch (e) {
  console.error('FAIL', e.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
