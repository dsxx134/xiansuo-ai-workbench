import { readFileSync } from 'node:fs';
import {
  handlePostToolUse,
  handlePreInvocation,
  handleSessionStart,
  handleStop,
} from './lib.mjs';

const eventArg = process.argv[2] ?? '';

function safeReadStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function main() {
  const payload = safeReadStdinJson();
  const eventName = String(payload.hookEventName || eventArg || '').trim();
  try {
    let out = {};
    if (eventName === 'SessionStart') out = handleSessionStart(payload);
    else if (eventName === 'PreInvocation') out = handlePreInvocation(payload);
    else if (eventName === 'PostToolUse') out = handlePostToolUse(payload);
    else if (eventName === 'Stop') out = handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    const fallback = eventName === 'Stop' ? { decision: '' } : {};
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
  }
}

main();
