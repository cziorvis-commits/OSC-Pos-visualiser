import { isIPv4 } from 'node:net';

// Saves the floor size and placement, the input selection and the input addresses from the UI
// into config.json.
// Only the block being saved is rewritten, so the rest of the file keeps its hand formatting.

// Checks a { width?, depth?, position: [x, y], rotation } body and rounds it to mm / 0.1°.
export function parsePlacement(body) {
  const { width, depth, position, rotation } = body ?? {};
  if (!Array.isArray(position) || position.length !== 2 || !position.every(Number.isFinite)) {
    throw new Error('position must be [x, y] in metres');
  }
  if (!Number.isFinite(rotation)) throw new Error('rotation must be a number of degrees');
  const mm = (v) => Math.round(v * 1000) / 1000 || 0; // `|| 0` turns -0 into 0
  const out = {};
  for (const [key, v] of [['width', width], ['depth', depth]]) {
    if (v === undefined) continue;
    if (!Number.isFinite(v) || v < 0.1 || v > 200) throw new Error(`${key} must be between 0.1 and 200 metres`);
    out[key] = mm(v);
  }
  return { ...out, position: position.map(mm), rotation: Math.round(rotation * 10) / 10 || 0 };
}

export const INPUTS = ['osc', 'psn', 'freed'];

// Checks an { osc, psn, freed } body of booleans; at least one input has to stay on.
export function parseInputs(body) {
  const out = {};
  for (const kind of INPUTS) {
    if (typeof body?.[kind] !== 'boolean') throw new Error(`${INPUTS.join(', ')} must each be true or false`);
    out[kind] = body[kind];
  }
  if (!Object.values(out).some(Boolean)) throw new Error('keep at least one input on');
  return out;
}

const port = (v, name) => {
  if (!Number.isInteger(v) || v < 1 || v > 65535) throw new Error(`${name} must be a whole number from 1 to 65535`);
  return v;
};

// Checks an { oscPort, psn: { group, port }, freed: { port } } body from Settings.
export function parseNetwork(body) {
  const group = typeof body?.psn?.group === 'string' ? body.psn.group.trim() : '';
  const first = Number(group.split('.')[0]);
  if (!isIPv4(group) || first < 224 || first > 239) {
    throw new Error('PSN group must be a multicast address, 224.0.0.0 to 239.255.255.255');
  }
  const out = {
    oscPort: port(body.oscPort, 'OSC port'),
    psn: { group, port: port(body.psn.port, 'PSN port') },
    freed: { port: port(body?.freed?.port, 'FreeD port') },
  };
  if (new Set([out.oscPort, out.psn.port, out.freed.port]).size < 3) {
    throw new Error('OSC, PSN and FreeD each need their own port');
  }
  return out;
}

function formatBlock(key, obj) {
  const value = (v) => (Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(', ')}]` : JSON.stringify(v));
  const lines = Object.entries(obj).map(([k, v]) => `    ${JSON.stringify(k)}: ${value(v)}`);
  return `${JSON.stringify(key)}: {\n${lines.join(',\n')}\n  }`;
}

// Returns the new config.json text with `patch` merged into its top-level `key` block
// (a flat object such as "stage" or "inputs").
export function updateBlockText(text, key, patch) {
  const config = JSON.parse(text);
  const merged = { ...config[key], ...patch };
  const block = new RegExp(`"${key}"\\s*:\\s*\\{[^{}]*\\}`);
  if (block.test(text)) {
    const next = text.replace(block, formatBlock(key, merged));
    JSON.parse(next); // never write a file the bridge can't read back
    return next;
  }
  return `${JSON.stringify({ ...config, [key]: merged }, null, 2)}\n`;
}

export const updateStageText = (text, patch) => updateBlockText(text, 'stage', patch);

// Returns the new config.json text with the top-level `key` (a number or string) set to `value`.
export function updateValueText(text, key, value) {
  const field = new RegExp(`("${key}"\\s*:\\s*)("[^"]*"|[^,\\s{}\\[\\]]+)`);
  if (!field.test(text)) return `${JSON.stringify({ ...JSON.parse(text), [key]: value }, null, 2)}\n`;
  const next = text.replace(field, (_, head) => head + JSON.stringify(value));
  JSON.parse(next); // never write a file the bridge can't read back
  return next;
}
