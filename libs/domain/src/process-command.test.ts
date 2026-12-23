import { describe, expect, it } from 'vitest';
import { parseProcessCommand } from './process-command.js';

describe('parseProcessCommand', () => {
  it.each(['monitor', 'sweeper', 'relay'] as const)('runs %s on its own', (role) => {
    expect(parseProcessCommand([role])).toEqual({ kind: 'workers', roles: [role] });
  });

  it('runs sweeper and relay in one process', () => {
    expect(parseProcessCommand(['sweeper', 'relay'])).toEqual({
      kind: 'workers',
      roles: ['sweeper', 'relay'],
    });
  });

  it.each(['api', 'migrate'] as const)('accepts %s on its own', (command) => {
    expect(parseProcessCommand([command])).toEqual({ kind: command });
  });

  it('passes check-readiness flags through', () => {
    expect(parseProcessCommand(['check-readiness', '--roles', 'relay'])).toEqual({
      kind: 'check-readiness',
      args: ['--roles', 'relay'],
    });
  });

  it('refuses to start without a role', () => {
    expect(() => parseProcessCommand([])).toThrow(/No process role given/);
  });

  it.each([[['worker']], [['sweeper', 'worker']], [['sweeper', 'check-readiness']], [['']]])(
    'refuses unknown role in %j',
    (argv) => {
      expect(() => parseProcessCommand(argv)).toThrow(/Unknown process role/);
    },
  );

  it.each([[['relay', 'relay']], [['sweeper', 'relay', 'sweeper']], [['api', 'api']]])(
    'refuses duplicate role in %j',
    (argv) => {
      expect(() => parseProcessCommand(argv)).toThrow(/Duplicate process role/);
    },
  );

  it.each([
    [['monitor', 'sweeper']],
    [['relay', 'monitor']],
    [['monitor', 'sweeper', 'relay']],
    [['api', 'relay']],
    [['migrate', 'sweeper']],
  ])('refuses to combine %j', (argv) => {
    expect(() => parseProcessCommand(argv)).toThrow(/cannot share a process/);
  });
});
