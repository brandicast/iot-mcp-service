import { createInterface } from 'node:readline/promises';
import { hashPassword } from '../src/http/auth.js';

async function main(): Promise<void> {
  let password = process.argv[2];
  if (!password) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      password = await rl.question('Enter Dashboard Admin Password: ');
    } finally {
      rl.close();
    }
  }

  if (!password || password.trim().length < 4) {
    console.error('Password must be at least 4 characters.');
    process.exit(1);
  }

  const hash = hashPassword(password);
  console.log(`DASHBOARD_ADMIN_PASS_HASH=${hash}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
