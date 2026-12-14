import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';

/**
 * `loadConfig` accepts an injected environment so a caller (or a test) can
 * describe a configuration without touching the real process. These tests pin
 * that contract for every field, and specifically for `PORT`, which used to be
 * read from `process.env` inside a helper and so ignored the injection.
 *
 * Every test that looks at the real process environment works inside
 * `vi.stubEnv`, which Vitest restores in `afterEach`; the injected-environment
 * tests deliberately set a *conflicting* global value to prove which one wins.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('loadConfig with an injected environment', () => {
  it('uses the injected PORT even when the real environment disagrees', () => {
    vi.stubEnv('PORT', '9001');

    const config = loadConfig({ PORT: '1234' });

    expect(config.port).toBe(1234);
    expect(config.port).not.toBe(9001);
    // The global value was only ever read by the old implementation; the
    // injected object is the sole source now, so it is still untouched here.
    expect(process.env.PORT).toBe('9001');
  });

  it('falls back to the documented default when the injected environment has no PORT', () => {
    vi.stubEnv('PORT', '9001');

    const config = loadConfig({ HOST: '127.0.0.1' });

    expect(config.port).toBe(8080);
    expect(process.env.PORT).toBe('9001');
  });

  it('reads the other fields from the injected environment too', () => {
    // Guards against a future helper dropping the injected object the same way
    // `readNumber` used to: every field must describe the supplied object.
    vi.stubEnv('HOST', 'global.invalid');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('LOG_LEVEL', 'error');
    vi.stubEnv('CORS_ORIGINS', 'https://global.invalid');
    vi.stubEnv('BUILD_ID', 'global-build');

    const config = loadConfig({
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      CORS_ORIGINS: 'https://a.example, https://b.example',
      BUILD_ID: 'injected-build',
    });

    expect(config).toEqual({
      host: '127.0.0.1',
      port: 8080,
      nodeEnv: 'test',
      logLevel: 'warn',
      corsOrigins: ['https://a.example', 'https://b.example'],
      buildId: 'injected-build',
    });
  });

  it('applies the existing defaults to an empty injected environment', () => {
    vi.stubEnv('PORT', '9001');

    expect(loadConfig({})).toEqual({
      host: '0.0.0.0',
      port: 8080,
      nodeEnv: 'development',
      logLevel: 'info',
      corsOrigins: ['*'],
      buildId: 'dev',
    });
  });
});

describe('loadConfig without an argument', () => {
  it('keeps reading the real process environment', () => {
    vi.stubEnv('PORT', '4321');

    expect(loadConfig().port).toBe(4321);
  });

  it('keeps the default when the real environment has no PORT', () => {
    vi.stubEnv('PORT', undefined as unknown as string);

    expect(loadConfig().port).toBe(8080);
  });
});

describe('numeric parsing and failure behaviour', () => {
  it('parses a valid numeric string', () => {
    expect(loadConfig({ PORT: '3000' }).port).toBe(3000);
  });

  it('treats an empty string as absent and uses the fallback', () => {
    // Preserved from the original helper: '' is "not configured", not zero.
    expect(loadConfig({ PORT: '' }).port).toBe(8080);
  });

  it('treats an undefined value as absent and uses the fallback', () => {
    expect(loadConfig({ PORT: undefined }).port).toBe(8080);
  });

  it('keeps the documented parsing semantics for numeric edge shapes', () => {
    // These are Number() semantics, not new rules: whitespace is trimmed by
    // coercion, decimals are not rounded, and there is no integer or range
    // check in the existing contract.
    expect(loadConfig({ PORT: ' 8080 ' }).port).toBe(8080);
    expect(loadConfig({ PORT: '8080.5' }).port).toBe(8080.5);
    // A bare "Infinity" is a finite check failure, deliberately (see below).
    expect(loadConfig({ PORT: '-1' }).port).toBe(-1);
  });

  it('throws the existing descriptive error for a non-numeric value', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(
      'Invalid PORT: expected a number, received "abc"',
    );
  });

  it('throws the existing descriptive error for a non-finite value', () => {
    expect(() => loadConfig({ PORT: 'Infinity' })).toThrow(
      'Invalid PORT: expected a number, received "Infinity"',
    );
  });

  it('reads the invalid value from the injected environment, not the global one', () => {
    // The error message must quote what the caller supplied: if the helper read
    // `process.env` it would report 9001 (or throw for a different reason).
    vi.stubEnv('PORT', '9001');

    expect(() => loadConfig({ PORT: 'definitely-not-a-number' })).toThrow(
      'Invalid PORT: expected a number, received "definitely-not-a-number"',
    );
  });
});

describe('side effects', () => {
  it('does not mutate the injected object or the real environment', () => {
    vi.stubEnv('PORT', '9001');
    vi.stubEnv('HOST', 'global.example');
    vi.stubEnv('BUILD_ID', 'global-build');

    const injected: NodeJS.ProcessEnv = {
      PORT: '1234',
      HOST: '127.0.0.1',
      CORS_ORIGINS: 'https://a.example,https://b.example',
    };
    const snapshot = { ...injected };

    loadConfig(injected);

    expect(injected).toEqual(snapshot);
    expect(Object.keys(injected)).toEqual(Object.keys(snapshot));
    // Nothing leaked back into the process environment.
    expect(process.env.PORT).toBe('9001');
    expect(process.env.HOST).toBe('global.example');
    expect(process.env.BUILD_ID).toBe('global-build');
  });
});
