import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';

const registries = new Map();
const own = (object, key) => Object.hasOwn(object ?? {}, key);
const clone = value => value === undefined ? undefined : structuredClone(value);
const hash = text => createHash('sha256').update(text).digest('hex');

// A small JSONC parser keeps source offsets so changing a setting does not
// reformat or discard another extension's settings and comments.
function parseDocument(text) {
  const tokens = [];
  for (let index = 0; index < text.length;) {
    const start = index;
    const char = text[index];
    if (/\s|\uFEFF/u.test(char)) { index++; continue; }
    if (text.startsWith('//', index)) {
      index = text.indexOf('\n', index + 2);
      if (index < 0) index = text.length;
      continue;
    }
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) throw new SyntaxError('Unterminated JSONC comment.');
      index = end + 2;
      continue;
    }
    if ('{}[]:,'.includes(char)) { tokens.push({ kind: char, start, end: ++index }); continue; }
    if (char === '"') {
      index++;
      while (index < text.length) {
        if (text[index] === '\\') { index += 2; continue; }
        if (text[index++] === '"') break;
      }
      tokens.push({ kind: 'value', value: JSON.parse(text.slice(start, index)), start, end: index });
      continue;
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(text.slice(index));
    if (!match) throw new SyntaxError(`Invalid JSONC token at offset ${index}.`);
    index += match[0].length;
    tokens.push({ kind: 'value', value: JSON.parse(match[0]), start, end: index });
  }
  let cursor = 0;
  const expect = kind => {
    const token = tokens[cursor++];
    if (token?.kind !== kind) throw new SyntaxError(`Expected ${kind} in JSONC document.`);
    return token;
  };
  function value() {
    const token = tokens[cursor];
    if (token?.kind === '{') {
      cursor++;
      const entries = [];
      const result = {};
      while (tokens[cursor]?.kind !== '}') {
        const key = expect('value');
        if (typeof key.value !== 'string') throw new SyntaxError('JSONC object keys must be strings.');
        expect(':');
        const child = value();
        Object.defineProperty(result, key.value, { value: child.value, enumerable: true, configurable: true, writable: true });
        const comma = tokens[cursor]?.kind === ',' ? tokens[cursor++] : undefined;
        entries.push({ key: key.value, keyToken: key, child, comma });
        if (!comma && tokens[cursor]?.kind !== '}') throw new SyntaxError('Expected a comma in JSONC object.');
      }
      const closing = expect('}');
      return { value: result, start: token.start, end: closing.end, closing, entries };
    }
    if (token?.kind === '[') {
      cursor++;
      const result = [];
      while (tokens[cursor]?.kind !== ']') {
        result.push(value().value);
        if (tokens[cursor]?.kind === ',') cursor++;
        else if (tokens[cursor]?.kind !== ']') throw new SyntaxError('Expected a comma in JSONC array.');
      }
      return { value: result, start: token.start, end: expect(']').end };
    }
    const primitive = expect('value');
    return { value: primitive.value, start: primitive.start, end: primitive.end };
  }
  const root = value();
  if (cursor !== tokens.length) throw new SyntaxError('Unexpected content after JSONC document.');
  if (root.value === null || Array.isArray(root.value) || typeof root.value !== 'object') {
    throw new SyntaxError('VS Code settings must be a JSONC object.');
  }
  return root;
}

export function parseJsonc(text) { return parseDocument(text).value; }

export function updateJsoncSetting(text, key, value, { objectPath = [] } = {}) {
  let root = parseDocument(text);
  for (const segment of objectPath) {
    const nested = root.entries.findLast(entry => entry.key === segment);
    if (!nested) {
      if (value === undefined) return text;
      let addition = { [key]: value };
      for (const remaining of objectPath.slice(objectPath.indexOf(segment) + 1).reverse()) addition = { [remaining]: addition };
      return updateJsoncSetting(text, segment, addition);
    }
    if (!nested.child.entries) throw new SyntaxError(`JSONC ${segment} must be an object.`);
    root = nested.child;
  }
  const entryIndex = root.entries.findLastIndex(entry => entry.key === key);
  const entry = root.entries[entryIndex];
  if (entry) {
    if (value !== undefined) return text.slice(0, entry.child.start) + JSON.stringify(value) + text.slice(entry.child.end);
    const edits = [[entry.keyToken.start, entry.comma?.end ?? entry.child.end, '']];
    if (!entry.comma && entryIndex > 0) {
      const previousComma = root.entries[entryIndex - 1].comma;
      edits.push([previousComma.start, previousComma.end, '']);
    }
    for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, start) + replacement + text.slice(end);
    return text;
  }
  if (value === undefined) return text;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const first = root.entries[0];
  const firstLine = first ? text.slice(text.lastIndexOf('\n', first.keyToken.start) + 1, first.keyToken.start) : '';
  const indent = /^\s*$/u.test(firstLine) && firstLine ? firstLine : '  ';
  const last = root.entries.at(-1);
  let closingOffset = root.closing.start;
  if (last && !last.comma) {
    text = text.slice(0, last.child.end) + ',' + text.slice(last.child.end);
    closingOffset++;
  }
  const closingLine = text.lastIndexOf('\n', closingOffset) + 1;
  const hasClosingLine = /^\s*$/u.test(text.slice(closingLine, closingOffset));
  const insertion = hasClosingLine ? closingLine : closingOffset;
  const addition = `${hasClosingLine ? '' : newline}${indent}${JSON.stringify(key)}: ${JSON.stringify(value)}${last?.comma ? ',' : ''}${newline}`;
  return text.slice(0, insertion) + addition + text.slice(insertion);
}

function extensionDirectory(extension) {
  return typeof extension === 'string' ? extension : extension?.directory ?? extension?.root ?? extension?.path ?? extension?.extensionDirectory;
}

// The installed bundle contains its complete settings registry and Zod schemas
// before the VS Code host. Initialize only that prefix, with no require, process,
// filesystem, editor API, timers, or activation entrypoint available.
export function extractExtensionSettingsRegistry(source) {
  const match = /([\w$]+)=\[\.\.\.([\w$]+)\],([\w$]+)=\2\.filter\(([\w$]+)=>\4\.agentAccess!=="hidden"\)/u.exec(source);
  if (!match) throw new Error('Cannot locate the installed Codex settings registry.');
  const start = source.lastIndexOf('var ', match.index);
  const end = source.indexOf('});', match.index) + 3;
  const header = /^var\s+(?:[\w$]+,)*([\w$]+)=g\(\(\)=>\{/u.exec(source.slice(start, match.index));
  const tail = source.slice(match.index, end);
  const definitionName = /([\w$]+)=\(0,[\w$.]+\)\(\(\)=>[\w$]+\.map\(/u.exec(tail)?.[1];
  const schemaName = /schema:([\w$]+)\.toJSONSchema\(/u.exec(tail)?.[1];
  if (!header || !definitionName || !schemaName || end < match.index) throw new Error('Unsupported Codex settings registry format.');
  const excluded = /function [\w$]+\(\{key:([\w$]+)\}\)\{return \1!==([\w$.]+)&&\1!==([\w$.]+)&&\1!==([\w$.]+)\}/u.exec(source);
  const excludedExpression = excluded ? `[${excluded.slice(2).join(',')}]` : '[]';
  const result = vm.runInNewContext(`${source.slice(0, end)};${header[1]}();({entries:${match[2]},definitions:${definitionName}(),excluded:${excludedExpression},toJSONSchema:${schemaName}.toJSONSchema})`, {
    require(name) { throw new Error(`Codex settings initialization requested an unavailable module: ${name}`); },
  }, { timeout: 3000 });
  const publicSchemas = new Map(result.definitions.map(definition => [definition.key, clone(definition.schema)]));
  const entries = result.entries.filter(entry => !result.excluded.includes(entry.key)).map(entry => ({
    key: entry.key, agentAccess: entry.agentAccess, default: clone(entry.default), description: entry.description,
    hostStorage: clone(entry.hostStorage),
    schema: publicSchemas.get(entry.key) ?? clone(result.toJSONSchema(entry.schema)),
    validate: value => {
      const parsed = entry.schema.safeParse(value);
      if (!parsed.success) throw new Error(`Invalid value for setting: ${entry.key}`);
      return clone(parsed.data);
    },
  }));
  Object.defineProperty(entries, 'excludedKeys', { value: clone(result.excluded) });
  return entries;
}

function manifestDefinition(key, property) {
  const schema = Object.fromEntries(Object.entries(property).filter(([name]) => ['type', 'enum', 'items', 'minimum', 'maximum'].includes(name)));
  return { key, agentAccess: 'hidden', default: clone(property.default), description: property.description,
    hostStorage: { kind: 'configuration', key }, schema,
    validate(value) {
      const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
      if (!(Array.isArray(property.type) ? property.type : [property.type]).includes(type) || property.enum && !property.enum.includes(value)) {
        throw new Error(`Invalid value for setting: ${key}`);
      }
      return clone(value);
    },
  };
}

async function loadRegistry(directory) {
  if (!registries.has(directory)) registries.set(directory, (async () => {
    const [source, manifestText] = await Promise.all([
      fs.readFile(path.join(directory, 'out', 'extension.js'), 'utf8'),
      fs.readFile(path.join(directory, 'package.json'), 'utf8'),
    ]);
    const manifest = JSON.parse(manifestText);
    const contributions = Array.isArray(manifest.contributes?.configuration) ? manifest.contributes.configuration : [manifest.contributes?.configuration];
    const properties = Object.assign({}, ...contributions.map(configuration => configuration?.properties ?? {}));
    const entries = extractExtensionSettingsRegistry(source);
    // VS Code contribution defaults can differ from registry defaults.
    for (const [name, property] of Object.entries(properties)) {
      if (!name.startsWith('chatgpt.')) continue;
      const key = name.slice('chatgpt.'.length);
      if (entries.excludedKeys.includes(key)) continue;
      const entry = entries.find(candidate => candidate.key === key);
      if (entry) entry.vscode = clone(property);
      else entries.push({ ...manifestDefinition(key, property), vscode: clone(property) });
    }
    return { entries, extensionId: `${manifest.publisher}.${manifest.name}` };
  })().catch(error => { registries.delete(directory); throw error; }));
  return registries.get(directory);
}

async function readDocument(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    try { return { filePath, text, revision: hash(text), value: parseJsonc(text), exists: true }; }
    catch (error) { throw new SyntaxError(`Cannot parse VS Code settings ${filePath}: ${error.message}`); }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { filePath, text: '{}\n', revision: null, value: {}, exists: false };
  }
}

export async function readVsCodeExtensionState(filePath, extensionId = 'openai.chatgpt') {
  if (!filePath) return {};
  try { await fs.access(filePath); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    const row = database.prepare('SELECT value FROM ItemTable WHERE lower(key) = ?').get(extensionId.toLowerCase());
    if (!row) return {};
    const value = JSON.parse(String(row.value));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } finally { database.close(); }
}

function defaultUserDirectory() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'User');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User');
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'Code', 'User');
}

export async function createVsCodeSettingsSource(options) {
  const directory = extensionDirectory(options.extension);
  const registry = options.registry ?? await loadRegistry(directory);
  return new VsCodeSettingsSource({ ...options, registry });
}

export class VsCodeSettingsSource {
  #entries;
  #revisions = new Map();
  #writeQueue = Promise.resolve();

  constructor({ registry, projectDirectory, userDataDirectory = defaultUserDirectory(), userSettingsPath,
    stateDatabasePath, workspaceFilePath, onWarning = () => {} }) {
    this.#entries = new Map(registry.entries.map(entry => [entry.key, entry]));
    this.extensionId = registry.extensionId ?? 'openai.chatgpt';
    this.projectDirectory = projectDirectory;
    this.workspaceFilePath = workspaceFilePath;
    this.userSettingsPath = userSettingsPath ?? path.join(userDataDirectory, 'settings.json');
    this.stateDatabasePath = stateDatabasePath === null ? null : stateDatabasePath ?? path.join(userDataDirectory, 'globalStorage', 'state.vscdb');
    this.onWarning = onWarning;
  }

  definition(key) {
    const entry = this.#entries.get(key);
    if (!entry) throw new Error(`Unknown setting: ${key}`);
    const { validate: _validate, ...definition } = entry;
    return clone(definition);
  }

  validate(key, value) {
    const entry = this.#entries.get(key);
    if (!entry) throw new Error(`Unknown setting: ${key}`);
    return entry.validate(value);
  }

  async #documents(options) {
    const directory = options.projectDirectory ?? this.projectDirectory;
    const workspaceFile = options.workspaceFilePath ?? this.workspaceFilePath;
    const paths = [this.userSettingsPath, ...(workspaceFile ? [workspaceFile] : []), ...(directory ? [path.join(directory, '.vscode', 'settings.json')] : [])];
    const documents = await Promise.all(paths.map(readDocument));
    for (const document of documents) this.#revisions.set(document.filePath, document.revision);
    return documents.map((document, index) => ({ ...document, kind: index === 0 ? 'user' : 'workspace',
      value: document.filePath === workspaceFile ? document.value.settings ?? {} : document.value }));
  }

  async snapshot(options = {}) {
    const [documents, extensionState] = await Promise.all([
      this.#documents(options), readVsCodeExtensionState(this.stateDatabasePath, this.extensionId).catch(error => {
        this.onWarning(`Cannot read VS Code extension preferences: ${error.message}`);
        return {};
      }),
    ]);
    const globalState = { ...extensionState, ...options.globalStateOverrides };
    const persistedAtomState = { ...extensionState['persisted-atom-state'], ...options.persistedAtomOverrides };
    const values = {};
    const configuredValues = {};
    for (const [key, entry] of this.#entries) {
      let configured;
      if (entry.hostStorage.kind === 'configuration') {
        for (const document of documents) {
          if (document.kind === 'workspace' && entry.vscode?.scope === 'application') continue;
          if (own(document.value, `chatgpt.${entry.hostStorage.key}`)) configured = document.value[`chatgpt.${entry.hostStorage.key}`] ?? undefined;
        }
      } else if (entry.hostStorage.kind === 'global-state') configured = globalState[entry.hostStorage.key];
      else if (entry.hostStorage.kind === 'persisted-atom') configured = persistedAtomState[entry.hostStorage.key];
      if (own(options.settingsOverrides, key)) configured = options.settingsOverrides[key];
      let parsed;
      try { parsed = entry.validate(configured); } catch {}
      if (parsed !== undefined) configuredValues[key] = clone(parsed);
      let effective = parsed;
      if (effective == null) {
        if (entry.hostStorage.kind === 'configuration' && own(entry.vscode, 'default')) {
          try { effective = entry.validate(entry.vscode.default ?? undefined); } catch {}
        }
        effective ??= entry.default;
      }
      if (effective !== undefined) values[key] = entry.validate(effective);
    }
    return { values, configuredValues, globalState, persistedAtomState,
      sources: documents.map(({ filePath, kind, revision, exists }) => ({ filePath, kind, revision, exists })),
      stateDatabasePath: this.stateDatabasePath };
  }

  async readAll(options = {}) {
    const { values, configuredValues } = await this.snapshot(options);
    return { values, configuredValues };
  }

  async read(key, options = {}) {
    this.definition(key);
    const { values, configuredValues } = await this.readAll(options);
    return { effective: values[key], configured: configuredValues[key] };
  }

  async readForAgent(options = {}) {
    const { values, configuredValues } = await this.readAll(options);
    const definitions = [...this.#entries.values()].filter(entry => entry.agentAccess !== 'hidden')
      .map(({ key, agentAccess, default: defaultValue, description, schema }) => ({ key, agentAccess, default: clone(defaultValue), description, schema: clone(schema) }));
    const keys = new Set(definitions.map(definition => definition.key));
    return { filePath: null,
      settings: Object.fromEntries(Object.entries(configuredValues).filter(([key]) => keys.has(key))),
      effectiveSettings: Object.fromEntries(Object.entries(values).filter(([key]) => keys.has(key))), definitions };
  }

  async readChatFontSettings(options = {}) {
    const documents = await this.#documents(options);
    const settings = Object.assign({}, ...documents.map(document => document.value));
    return { chatFontSize: typeof settings['chat.fontSize'] === 'number' ? settings['chat.fontSize'] : null,
      chatCodeFontSize: typeof settings['chat.editor.fontSize'] === 'number' ? settings['chat.editor.fontSize'] : null };
  }

  async write(key, value, options = {}) {
    const operation = this.#writeQueue.then(() => this.#write(key, value, options));
    this.#writeQueue = operation.catch(() => {});
    return operation;
  }

  async #write(key, value, options) {
    const definition = this.definition(key);
    if (definition.hostStorage.kind !== 'configuration') throw new Error(`Setting ${key} uses VS Code state storage and requires a browser override.`);
    const parsed = value === undefined ? undefined : this.validate(key, value);
    const directory = options.projectDirectory ?? this.projectDirectory;
    const workspaceFilePath = options.workspaceFilePath ?? this.workspaceFilePath;
    const workspaceSettingsPath = directory ? path.join(directory, '.vscode', 'settings.json') : null;
    let filePath = this.userSettingsPath;
    if (definition.vscode?.scope !== 'application' && (workspaceSettingsPath || workspaceFilePath)) {
      if (options.target === 'workspace' || !options.target && ['commentCodeLensEnabled', 'openOnStartup'].includes(key)) filePath = workspaceFilePath ?? workspaceSettingsPath;
      else if (options.target !== 'user') {
        for (const candidate of [workspaceFilePath, workspaceSettingsPath].filter(Boolean)) {
          const workspace = await readDocument(candidate);
          const settings = candidate === workspaceFilePath ? workspace.value.settings : workspace.value;
          if (own(settings, `chatgpt.${definition.hostStorage.key}`)) filePath = candidate;
        }
      }
    }
    const expectedRevision = own(options, 'expectedRevision') ? options.expectedRevision : this.#revisions.get(filePath);
    const document = await readDocument(filePath);
    if (expectedRevision !== undefined && expectedRevision !== document.revision) throw new Error(`VS Code settings changed since they were read: ${filePath}`);
    const updated = updateJsoncSetting(document.text, `chatgpt.${definition.hostStorage.key}`, parsed,
      { objectPath: filePath === workspaceFilePath ? ['settings'] : [] });
    parseDocument(updated);
    if (updated === document.text) return { filePath, revision: document.revision };
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = path.join(path.dirname(filePath), `.codex-settings-${randomUUID()}.tmp`);
    try {
      const mode = document.exists ? (await fs.stat(filePath)).mode : undefined;
      await fs.writeFile(temporaryPath, updated, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
      const current = await readDocument(filePath);
      if (current.revision !== document.revision) throw new Error(`VS Code settings changed during the update: ${filePath}`);
      await fs.rename(temporaryPath, filePath);
      const revision = hash(updated);
      this.#revisions.set(filePath, revision);
      return { filePath, revision };
    } finally { await fs.rm(temporaryPath, { force: true }); }
  }
}
