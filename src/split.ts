import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ParsedCommand, ShellCall, Uncertainty } from "./contracts.ts";

export type Connector = "&&" | "||" | ";" | "|" | "\n";

export interface ShellSegment extends ParsedCommand {
  readonly before: Connector | null;
  readonly after: Connector | null;
  readonly shellDepth: number;
  /** Lexical path for a slash-qualified executable, not a trusted resolution. */
  readonly executablePath: string | null;
  readonly projectLocalExecutable: boolean;
}

const maxLength = 64 * 1024;
const maxTokens = 2048;
const maxDepth = 4;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const reserved = new Set(["if", "then", "elif", "else", "fi", "for", "select", "while", "until", "do", "done", "case", "esac", "function", "coproc", "in", "!", "time", "[[", "]]"]);
const opaqueBuiltins = new Set([
  "eval", "exec", "exit", "return", "break", "continue", "set", "shopt", "alias", "unalias", "unset", "trap", "enable",
  "read", "getopts", "hash", "declare", "typeset", "local", "pushd", "popd", "builtin", "command", "deactivate", "logout",
]);
const scopeKeys = new Set([
  "HOME", "PREFIX", "DESTDIR", "NPM_CONFIG_PREFIX", "npm_config_prefix", "NPM_CONFIG_GLOBAL", "npm_config_global",
  "NPM_CONFIG_DRY_RUN", "npm_config_dry_run",
  "NPM_CONFIG_LOCATION", "npm_config_location", "NPM_CONFIG_USERCONFIG", "npm_config_userconfig",
  "VIRTUAL_ENV", "PIP_TARGET", "PIP_PREFIX", "PIP_CONFIG_FILE", "UV_PROJECT_ENVIRONMENT", "UV_TOOL_DIR",
  "PIPX_HOME", "CARGO_HOME", "CARGO_INSTALL_ROOT", "GOBIN", "GOPATH", "HOMEBREW_PREFIX",
  "PLAYWRIGHT_BROWSERS_PATH", "DOCKER_HOST", "DOCKER_CONTEXT",
  "PIPX_BIN_DIR", "PIPX_MAN_DIR",
]);
// These can change the meaning of argv or cd. Their values are not needed.
const opaqueScopeKeys = new Set(["PATH", "CDPATH", "BASH_ENV", "ENV", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PYTHONPATH", "IFS"]);

type Word = { text: string; plain: boolean; dynamic: boolean; assignment: boolean };
type Token = Word | Connector;
type Group = { words: Word[]; before: Connector | null; after: Connector | null };

// Included in the evidence cache key when parser semantics change.
export const shellParserVersion = 6;

function tokenize(text: string): { tokens: Token[]; redirected: boolean } | null {
  if (text.length > maxLength || text.includes("\0")) return null;
  const tokens: Token[] = [];
  let redirected = false;
  let word: Word | undefined;
  let quote: "'" | '"' | undefined;
  const start = () => word ??= { text: "", plain: true, dynamic: false, assignment: false };
  function flush() {
    if (word) tokens.push(word);
    word = undefined;
  }

  for (let i = 0; i < text.length; i++) {
    if (tokens.length > maxTokens) return null;
    const c = text[i];
    const next = text[i + 1];
    if (quote === "'") {
      if (c === quote) quote = undefined;
      else start().text += c;
      continue;
    }
    if (c === "\\") {
      if (next === undefined) return null;
      if (next === "\n") {
        i++;
        continue;
      }
      if (!quote || ['"', "\\", "$", "`"].includes(next)) {
        start().plain = false;
        start().text += next;
        i++;
      } else start().text += c;
      continue;
    }
    if (quote) {
      if (c === quote) quote = undefined;
      else {
        if (c === "`" || (c === "$" && (next === "(" || next === "{"))) return null;
        if (c === "$") start().dynamic = true;
        start().text += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      start().plain = false;
      quote = c;
      continue;
    }
    if (c === "#" && !word) {
      // A comment ends at the physical newline, including when it has a backslash.
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
      continue;
    }
    if (c === " " || c === "\t") {
      flush();
      continue;
    }
    if (c === ";" || c === "\n" || c === "|" || c === "&") {
      let connector: Connector;
      if ((c === "|" || c === "&") && next === c) {
        connector = c === "|" ? "||" : "&&";
        i++;
      } else {
        if (c === "&") return null;
        connector = c;
      }
      flush();
      tokens.push(connector);
      continue;
    }
    // Recognize the common stderr-to-stdout suffix as evidence only. Don't
    // accept file redirects, other fd operations, or read redirect contents.
    if (!word && c === "2" && text.startsWith("2>&1", i) && typeof tokens.at(-1) === "object"
      && (i + 4 === text.length || /[ \t\n;|&]/.test(text[i + 4]))) {
      redirected = true;
      i += 3;
      continue;
    }
    // Other redirects, grouping, and substitutions are outside this subset.
    if ("<>(){}`".includes(c) || (c === "$" && (next === "'" || next === '"'))) return null;
    const current = start();
    if (c === "=" && current.plain && identifier.test(current.text)) current.assignment = true;
    if (c === "$" || "*?[".includes(c) || (c === "~" && (!current.text || current.assignment))) current.dynamic = true;
    current.text += c;
  }
  if (quote) return null;
  flush();
  return tokens.length <= maxTokens ? { tokens, redirected } : null;
}

function group(tokens: Token[]): Group[] | null {
  const groups: Group[] = [];
  let words: Word[] = [];
  let before: Connector | null = null;
  for (const token of tokens) {
    if (typeof token !== "string") {
      words.push(token);
      continue;
    }
    if (!words.length) {
      if (token !== "\n") return null;
      continue; // blank lines and continuations after &&, ||, or |
    }
    groups.push({ words, before, after: token });
    words = [];
    before = token;
  }
  if (words.length) groups.push({ words, before, after: null });
  else if (before && before !== ";" && before !== "\n") return null;
  else if (groups.length) groups[groups.length - 1].after = null;
  return groups;
}

type Context = ParsedCommand["context"];
type Prefix = { rest: Word[]; context: Context; unsafeScope: boolean; wrapper: boolean };

function assignment(word: Word): [string, string] | undefined {
  const equals = word.text.indexOf("=");
  const key = word.text.slice(0, equals);
  return equals > 0 && identifier.test(key) ? [key, word.text.slice(equals + 1)] : undefined;
}

function withAssignments(context: Context, words: Word[]): Pick<Prefix, "context" | "unsafeScope"> {
  const scopeOverrides = { ...context.scopeOverrides };
  let { virtualEnv } = context;
  let unsafeScope = false;
  for (const word of words) {
    const pair = assignment(word);
    if (!pair) continue;
    const [key, value] = pair;
    if (opaqueScopeKeys.has(key) || (/^npm_config_/i.test(key) && !scopeKeys.has(key))) unsafeScope = true;
    if (!scopeKeys.has(key) || word.dynamic) continue;
    scopeOverrides[key] = value;
    if (key === "VIRTUAL_ENV") virtualEnv = value ? resolve(context.cwd, value) : null;
  }
  return { context: { ...context, scopeOverrides, virtualEnv }, unsafeScope };
}

function prefixes(words: Word[], context: Context): Prefix | null {
  let index = 0;
  let wrapper = false;
  let sudo = context.sudo;
  const assignments: Word[] = [];
  while (words[index]?.assignment) assignments.push(words[index++]);
  while (index < words.length) {
    const name = words[index].text;
    if (name === "sudo" && !sudo) {
      index++;
      sudo = wrapper = true;
      while (["-n", "-E", "-H"].includes(words[index]?.text)) index++;
      if (words[index]?.text === "--") index++;
      else if (words[index]?.text.startsWith("-")) return null;
      while (words[index] && assignment(words[index])) assignments.push(words[index++]);
    } else if (name === "env") {
      index++;
      wrapper = true;
      if (words[index]?.text === "--") index++;
      else if (words[index]?.text.startsWith("-")) return null;
      while (words[index] && assignment(words[index])) assignments.push(words[index++]);
    } else break;
  }
  return { rest: words.slice(index), wrapper, ...withAssignments({ ...context, sudo }, assignments) };
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function walk(call: ShellCall, text: string, initial: Context, inherited: Set<Uncertainty>, shellDepth: number): ShellSegment[] {
  const lexed = tokenize(text);
  const groups = lexed && group(lexed.tokens);
  if (!lexed || !groups || groups.some(({ words }) => words[0].plain && reserved.has(words[0].text))) return [];

  const uncertain = new Set(inherited);
  if (lexed.redirected || groups.some(({ after }) => after !== null && after !== "&&")) uncertain.add("execution");
  // A later expansion (e.g. echo "$?") cannot change earlier literal argv.
  // Keep the whole call manual, and taint scope/arguments from the expansion onward.
  if (groups.some(({ words }) => words.some(({ dynamic }) => dynamic))) uncertain.add("execution");
  let context = initial;
  const segments: ShellSegment[] = [];
  // Groups joined only by && from the start always run before anything after them.
  let leading = true;
  for (const { words, before, after } of groups) {
    const ordered: boolean = leading && after === "&&";
    leading = ordered;
    if (words.some(({ dynamic }) => dynamic)) uncertain.add("expansion");
    const parsed = prefixes(words, context);
    if (!parsed) {
      uncertain.add("execution");
      continue;
    }
    const { rest, wrapper } = parsed;
    const certainty = new Set(uncertain);
    if (parsed.unsafeScope) certainty.add("scope");
    const canUpdate = !wrapper && (!certainty.size
      || (ordered && !parsed.unsafeScope && [...certainty].every((flag) => flag === "execution")));
    if (!rest.length) {
      if (canUpdate) context = parsed.context;
      else if (parsed.unsafeScope) uncertain.add("scope");
      continue;
    }
    const argv = rest.map(({ text: value }) => value);
    const [name, ...args] = argv;
    const localArgs = args[0] === "--" ? args.slice(1) : args;
    if (!wrapper && name === "export") {
      if (canUpdate && rest.slice(1).every((word) => word.assignment)) {
        const exported = withAssignments(parsed.context, rest.slice(1));
        context = exported.context;
        if (exported.unsafeScope) uncertain.add("scope");
      } else uncertain.add("scope");
      continue;
    }
    if (!wrapper && name === "cd") {
      if (canUpdate && localArgs.length === 1 && localArgs[0] && !localArgs[0].startsWith("-")) {
        context = { ...context, cwd: resolve(context.cwd, localArgs[0]) };
      } else uncertain.add("scope");
    } else if (!wrapper && (name === "source" || name === ".")) {
      if (canUpdate && localArgs.length === 1 && /(?:^|\/)bin\/activate$/.test(localArgs[0])) {
        context = { ...context, virtualEnv: dirname(dirname(resolve(context.cwd, localArgs[0]))) };
      } else uncertain.add("scope");
      // Even a conventionally named activation file may run arbitrary shell code.
      uncertain.add("execution");
    } else if (!wrapper && (opaqueBuiltins.has(name) || (name === "printf" && args[0] === "-v"))) {
      uncertain.add("execution");
    }

    const piped = before === "|" || after === "|";
    if ((name === "bash" || name === "sh") && args[0] === "-c") {
      if (!piped && args.length === 2 && !rest[2].dynamic && shellDepth < maxDepth) {
        segments.push(...walk(call, args[1], parsed.context, certainty, shellDepth + 1));
      }
      continue;
    }
    if (!name) continue;
    const executablePath = name.includes("/") && !rest[0].dynamic ? resolve(parsed.context.cwd, name) : null;
    segments.push({
      call, argv, context: parsed.context, uncertainty: [...certainty], before, after, shellDepth, executablePath,
      projectLocalExecutable: executablePath !== null && within(call.cwd, executablePath),
    });
  }
  return segments;
}

export function cargoTailInstall(text: string): string | undefined {
  return /^cargo install ([A-Za-z][A-Za-z0-9_-]{0,63}) 2>&1 \| tail -(?:n )?[1-9]\d{0,3}$/.exec(text)?.[1];
}

const statusReport = /;[ \t]*echo[ \t]+exit=\$\{PIPESTATUS\[0\]\}[ \t]*$/;

/**
 * The command text evidence is parsed from. A trailing literal
 * \`; echo exit=\${PIPESTATUS[0]}\` is dropped: it runs after the install and
 * cannot change its argv or scope. Compare commands through this, so the
 * stored evidence and a fresh read of the same session agree.
 */
export function evidenceCommand(command: string): string {
  return command.replace(statusReport, "");
}

/** Parse evidence only: never start a shell, expand arguments, or inspect paths. */
export function parseShellCall(call: ShellCall): ShellSegment[] {
  if (!isAbsolute(call.cwd)) return [];
  // Agents commonly append this literal pipeline-status report. It runs only
  // after the install pipeline and cannot alter its argv or scope.
  const text = evidenceCommand(call.command);
  const inherited = new Set<Uncertainty>();
  if (call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0)) inherited.add("execution");
  const source = text === call.command ? call : { ...call, command: text };
  const segments = walk(source, text, { cwd: call.cwd, virtualEnv: null, sudo: false, scopeOverrides: {} }, inherited, 0);
  // A successful tail alone proves nothing. Only the exact literal two-stage
  // form with a matching Cargo receipt can establish the first stage ran.
  const receipt = call.result.cargoReceipt;
  if (receipt && !inherited.size && segments.length === 2
    && cargoTailInstall(call.command) === receipt.name
    && segments[0].argv[2] === receipt.name && segments[0].uncertainty.every((flag) => flag === "execution")) {
    segments[0] = { ...segments[0], uncertainty: [] };
  }
  return segments;
}
