import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

describe('Part 2 Developer Experience (OpenAPI spec, CI workflow, demo script)', () => {
  it('documents every required contract endpoint and extension in openapi.yaml', () => {
    const spec = fs.readFileSync(path.join(ROOT, 'openapi.yaml'), 'utf8');
    expect(spec).toContain('openapi: 3.0.3');

    const requiredPaths = [
      '/api/health:',
      '/api/health/db:',
      '/api/auth/signup:',
      '/api/auth/login:',
      '/api/matches:',
      '/api/matches/{id}:',
      '/api/matches/{id}/balls:',
      '/api/matches/{id}/predictions:',
      '/api/matches/{id}/leaderboard:',
      '/api/matches/{id}/chat:',
      '/api/matches/{id}/ask:',
      '/api/matches/{id}/simulate:',
      '/api/matches/{id}/summary:',
      '/api/matches/{id}/insights:',
      '/api/matches/{id}/reactions:',
      '/api/metrics:',
    ];
    for (const p of requiredPaths) {
      expect(spec, `Missing path ${p} in openapi.yaml`).toContain(p);
    }

    // Verify all mandated error status codes are documented
    for (const code of ["'400':", "'401':", "'403':", "'409':", "'422':", "'429':", "'503':"]) {
      expect(spec).toContain(code);
    }
  });

  it('configures CI workflow with typecheck, tests, and production build', () => {
    const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('npm run typecheck');
    expect(ci).toContain('npm test');
    expect(ci).toContain('npm run build');
    expect(ci).toContain('krikbuzz_test');
  });

  it('provides one-command npm run demo guard refusing public schema', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.demo).toBe('tsx scripts/demo.ts');

    const demoSrc = fs.readFileSync(path.join(ROOT, 'scripts/demo.ts'), 'utf8');
    expect(demoSrc).toContain('krikbuzz_dev');
    expect(demoSrc).toContain('must not run on schema "public"');
  });
});
