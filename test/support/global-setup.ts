import { execSync } from 'node:child_process';

/** Apply migrations to the test database once per run (skipped for unit-only runs). */
export default function setup(): void {
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/esim_test?schema=public';
  if (process.argv.some((a) => a.includes('test/unit'))) return;
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url } });
}
