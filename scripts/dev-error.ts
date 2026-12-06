// Sends simulated multiline errors to a running Vite / Tauri dev window.
//   npm run dev:error -- sites:3
//   npm run dev:error -- app:2 pane-a:4
//   npm run dev:error -- all:3
//   npm run dev:error -- clear
import path from 'node:path';
import process from 'node:process';

export const DEV_ERROR_TARGETS = ['app', 'pane-a', 'pane-b', 'sites', 'settings', 'all'] as const;
export type DevErrorCliTarget = (typeof DEV_ERROR_TARGETS)[number] | 'clear';

export const MAX_DEV_ERROR_LINES = 50;
const DEFAULT_DEV_URL = 'http://127.0.0.1:5173';
const DEV_ERROR_PATH = '/__dev/error';

export interface DevErrorCommand {
  target: DevErrorCliTarget;
  lines: number;
}

const TARGET_SET = new Set<string>(DEV_ERROR_TARGETS);

const CODES = ['SFTP 503', 'FTP 421', 'TLS 408', 'DAV 423', 'EACCES', 'EIO', 'EBUSY', 'ENOENT'];
const VERBS = [
  'timeout reading',
  'peer reset on',
  'locked target',
  'checksum fail',
  'denied write to',
  'stale handle on',
  'quota hit in',
  'broken pipe at',
];
const DIRS = ['/srv/data', '/var/tmp', '/opt/sync', '/home/box', '/mnt/drop', '/etc/conf'];
const EXTS = ['dat', 'tmp', 'log', 'tar', 'bin', 'cfg', 'pak', 'idx'];

function pick<T>(items: readonly T[], random: () => number): T {
  const index = Math.min(items.length - 1, Math.floor(random() * items.length));
  return items[index] as T;
}

function randomHex(length: number, random: () => number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += Math.floor(random() * 16).toString(16);
  }
  return out;
}

/**
 * Generates `count` short ASCII error lines joined by `\n`.
 * Each line stays under ~44 chars so `N` lines render as `N` distinct visual
 * lines even inside narrow dialogs such as the 440px Site Manager.
 */
export function generateErrorText(count: number, random: () => number = Math.random): string {
  if (count <= 0) return '';
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const code = pick(CODES, random);
    const verb = pick(VERBS, random);
    const dir = pick(DIRS, random);
    const ext = pick(EXTS, random);
    lines.push(`${code}: ${verb} ${dir}/${randomHex(4, random)}.${ext}`);
  }
  return lines.join('\n');
}

export function parseDevErrorArg(arg: string): DevErrorCommand {
  const trimmed = arg.trim().toLowerCase();
  if (trimmed === 'clear') return { target: 'clear', lines: 0 };

  const colonIndex = trimmed.indexOf(':');
  const target = colonIndex === -1 ? trimmed : trimmed.slice(0, colonIndex);
  const rawCount = colonIndex === -1 ? '1' : trimmed.slice(colonIndex + 1);

  if (!TARGET_SET.has(target)) {
    throw new Error(
      `Unknown target "${arg}". Expected one of: ${DEV_ERROR_TARGETS.join(', ')}, clear.`,
    );
  }
  if (!/^\d+$/.test(rawCount)) {
    throw new Error(
      `Invalid line count in "${arg}". Expected an integer 0..${MAX_DEV_ERROR_LINES}.`,
    );
  }
  const lines = Number(rawCount);
  if (lines > MAX_DEV_ERROR_LINES) {
    throw new Error(`Line count ${lines} in "${arg}" exceeds max ${MAX_DEV_ERROR_LINES}.`);
  }
  return { target: target as DevErrorCliTarget, lines };
}

function usage(): string {
  return [
    'Usage: npm run dev:error -- <target[:lines]> [<target[:lines]> ...]',
    '',
    'Targets:',
    '  app[:N]       Main window status strip (above footer)',
    '  pane-a[:N]    Left / top file pane',
    '  pane-b[:N]    Right / bottom file pane',
    '  sites[:N]     Site Manager / Local Paths Manager dialog',
    '  settings[:N]  Settings dialog',
    '  all[:N]       Every target at once',
    '  clear         Clear all targets',
    '',
    'Examples:',
    '  npm run dev:error -- sites:3',
    '  npm run dev:error -- app:2 pane-a:5',
    '  npm run dev:error -- sites:0',
    '  npm run dev:error -- clear',
    '',
    `Default line count is 1 (0 clears that target, max ${MAX_DEV_ERROR_LINES}).`,
    `Server URL defaults to ${DEFAULT_DEV_URL} (override with FTPEACH_DEV_URL).`,
  ].join('\n');
}

async function sendCommand(baseUrl: string, command: DevErrorCommand): Promise<void> {
  const message = command.target === 'clear' ? '' : generateErrorText(command.lines);
  const endpoint = `${baseUrl.replace(/\/+$/, '')}${DEV_ERROR_PATH}`;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: command.target, message }),
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `Could not reach Vite dev server at ${baseUrl} (${detail}). Start "npm run dev" or "npm run tauri dev" first.`,
      { cause },
    );
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Dev server at ${endpoint} returned ${response.status}${body ? `: ${body}` : ''}. If you just pulled this script, restart "npm run tauri dev".`,
    );
  }

  const data = (await response.json()) as { clients?: number };
  const clients = typeof data.clients === 'number' ? data.clients : 0;
  const summary =
    command.target === 'clear'
      ? 'clear'
      : command.lines === 0
        ? `${command.target}: clear`
        : `${command.target}: ${command.lines} line${command.lines === 1 ? '' : 's'}`;
  const note = clients === 0 ? ' (no dev window connected)' : '';
  console.log(`${summary} -> ${clients} client(s)${note}`);
}

async function main(argv: string[]): Promise<void> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(usage());
    process.exit(argv.length === 0 ? 1 : 0);
  }

  const commands = argv.map(parseDevErrorArg);
  const baseUrl = process.env.FTPEACH_DEV_URL || DEFAULT_DEV_URL;
  for (const command of commands) {
    await sendCommand(baseUrl, command);
  }
}

if (import.meta.filename === path.resolve(process.argv[1] ?? '')) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
