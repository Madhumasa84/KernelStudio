// Run configurations: how Run starts a file. They are kept with the user's
// settings as plain text. The runtime leaves them out of workspace archives
// and takes none from one, so an archive cannot bring a command for Run.

export interface RunConfig {
  /** As typed on a command line: `--epochs 3 --name "my run"`. */
  args: string;
  /** `NAME=value`, one per line. */
  env: string;
  /** Folder to run in, from the workspace root; empty is the file's folder. */
  cwd: string;
  /** The command that is given the file; empty picks one by its extension. */
  interpreter: string;
}

export const NO_CONFIG: RunConfig = { args: "", env: "", cwd: "", interpreter: "" };
const FIELDS = ["args", "env", "cwd", "interpreter"] as const;

export const isConfigured = (c?: RunConfig) => !!c && FIELDS.some((f) => c[f].trim() !== "");

/**
 * Words of a command line: spaces separate, quotes group, a backslash takes
 * the next character as it is. Nothing is expanded: `$HOME` stays `$HOME`.
 */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let word = "", open = false, quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"' && i + 1 < line.length && '"\\'.includes(line[i + 1])) word += line[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      open = true;
    } else if (ch === "\\" && i + 1 < line.length) {
      word += line[++i];
      open = true;
    } else if (/\s/.test(ch)) {
      if (open) words.push(word);
      word = "";
      open = false;
    } else {
      word += ch;
      open = true;
    }
  }
  if (quote) throw new Error(`a ${quote} is not closed`);
  if (open) words.push(word);
  return words;
}

/** `NAME=value` lines; blank lines and lines that start with # are skipped. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const name = eq < 0 ? line : line.slice(0, eq).trim();
    if (eq < 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${line}" is not NAME=value`);
    env[name] = line.slice(eq + 1);
  }
  return env;
}

/** The `term.create` request that runs a file with its configuration. Throws on a malformed one. */
export function runRequest(root: string, path: string, c: RunConfig = NO_CONFIG) {
  const args = splitWords(c.args), interpreter = splitWords(c.interpreter), env = parseEnv(c.env);
  const cwd = c.cwd.trim().replace(/^\/+|\/+$/g, "");
  return {
    kind: "run", file: { root, path },
    ...(args.length ? { args } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(interpreter.length ? { interpreter } : {}),
    ...(c.cwd.trim() ? { cwd: { root, path: cwd } } : {}),
  };
}

/** What is wrong with a configuration as typed, or null. */
export function configError(c: RunConfig): string | null {
  try {
    runRequest("", "", c);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Configurations as stored in settings: anything that is not one is dropped. */
export function readConfigs(stored: unknown): Record<string, RunConfig> {
  const out: Record<string, RunConfig> = {};
  if (!stored || typeof stored !== "object") return out;
  for (const [key, v] of Object.entries(stored as Record<string, any>)) {
    if (!v || typeof v !== "object") continue;
    const c = Object.fromEntries(FIELDS.map((f) => [f, typeof v[f] === "string" ? v[f] : ""])) as unknown as RunConfig;
    if (isConfigured(c)) out[key] = c;
  }
  return out;
}
