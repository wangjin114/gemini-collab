// Invoked only by install.ps1, inside its exclusive upgrade lock.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL(".", import.meta.url));
const [target, stage, ...overrides] = process.argv.slice(2);
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
function plain(file) {
  if (exists(file)?.isSymbolicLink()) throw new Error("Refusing a linked installer path");
  return file;
}
function readObject(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(plain(file), "utf8").replace(/^\uFEFF/, ""));
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch { /* Never print configuration values in parse errors. */ }
  throw new Error("Invalid " + path.basename(file) + ". Repair it before upgrading.");
}

for (const name of ["plugin.json", "README.md", "README.zh-CN.md", "CHANGELOG.md", "LICENSE",
  "assets", "rules", "skills", "scripts", "server", "templates"]) {
  fs.cpSync(path.join(source, name), path.join(stage, name), {
    recursive: true,
    filter(file) {
      const base = path.basename(file);
      if (["node_modules", "AGENTS.local.md", "AGENTS.local.md.bak"].includes(base) || base.startsWith(".")) return false;
      plain(file);
      return true;
    },
  });
}
const manifest = readObject(path.join(stage, "plugin.json"));
if (manifest.name !== "gemini-collab" || manifest.version !== readObject(path.join(stage, "server/package.json")).version)
  throw new Error("Inconsistent plugin package");

const output = path.join(stage, "mcp_config.json");
const defaults = readObject(output).mcpServers.edge;
if (exists(target) && fs.readdirSync(target).length) {
  if (readObject(path.join(target, "plugin.json")).name !== manifest.name)
    throw new Error("Target belongs to a different plugin");
  const rules = plain(path.join(target, "rules"));
  for (const name of ["AGENTS.local.md", "AGENTS.local.md.bak"]) {
    const file = plain(path.join(rules, name));
    if (exists(file)) fs.copyFileSync(file, path.join(stage, "rules", name));
  }
  const original = path.join(target, "mcp_config.json");
  if (exists(original)) {
    const config = readObject(original);
    const object = x => x && typeof x === "object" && !Array.isArray(x);
    if (!object(config.mcpServers)) throw new Error("Invalid mcpServers configuration");
    const edge = config.mcpServers.edge ??= defaults;
    if (!object(edge) || (edge.env !== undefined && !object(edge.env))) throw new Error("Invalid edge configuration");
    edge.command ??= defaults.command;
    edge.args ??= defaults.args;
    edge.env = { ...defaults.env, ...edge.env };
    for (const name of overrides) edge.env[name] = defaults.env[name];
    fs.writeFileSync(output, JSON.stringify(config, null, 2) + "\n");
  }
}
