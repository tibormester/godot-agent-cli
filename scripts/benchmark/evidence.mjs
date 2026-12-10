import { cpSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function sizeKey(data) {
  const header = Buffer.from(data.slice(0, 32), 'base64');
  return header.length === 24 && header.toString('ascii', 12, 16) === 'IHDR'
    ? `${header.readUInt32BE(16)}x${header.readUInt32BE(20)}` : null;
}

export function collectEvidence(project, directory, events) {
  const capturesByLaunch = [];
  for (const event of events) {
    const item = event.item;
    if (event.type !== 'item.completed' || item?.type !== 'mcp_tool_call' ||
        item.server !== 'benchmark' || item.status !== 'completed') continue;
    if (item.tool === 'game_run') capturesByLaunch.push([]);
    if (item.tool === 'game_screenshot' && capturesByLaunch.length) {
      const frame = item.result?.content?.find(part => part.type === 'image' && part.mimeType === 'image/png');
      if (frame?.data) capturesByLaunch.at(-1).push(frame.data);
    }
  }
  const launches = capturesByLaunch.filter(captures => captures.length);
  const first = launches[0]?.at(-1);
  const last = launches.length > 1 && first
    ? launches.at(-1).findLast(data => sizeKey(data) === sizeKey(first)) : null;
  const screenshots = first && last ? [first, last] : [];
  const root = realpathSync(project) + path.sep;
  return ['before', 'after'].map((name, index) => {
    const local = path.join(project, 'benchmark-evidence', `${name}.png`);
    const destination = path.join(directory, `${name}.png`);
    if (existsSync(local) && realpathSync(local).startsWith(root)) cpSync(local, destination);
    else if (screenshots[index]) writeFileSync(destination, Buffer.from(screenshots[index], 'base64'));
    return existsSync(destination) ? destination : null;
  });
}
