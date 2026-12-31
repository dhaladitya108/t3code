// oxlint-disable-next-line effecttsgo/node-builtin-import -- logs run to gigabytes, so read them as plain streams
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- logs run to gigabytes, so read them as plain streams
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- logs run to gigabytes, so read them as plain streams
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import type { SkillUsage } from "@t3tools/contracts/skillsCatalog";

interface SkillUse {
  readonly name: string;
  readonly at: string;
  /** Kept by copies of a chat, so a forked one does not count twice. */
  readonly key: string;
}

type Json = Record<string, unknown>;
const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null;

function parseLine(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isJson(value) ? value : undefined;
  } catch {
    // The last line of a running chat can be cut off.
    return undefined;
  }
}

/** Skills that a line of a Claude Code chat log shows running. */
export function claudeSkillUses(line: string): SkillUse[] {
  // Most lines are neither, and logs run to gigabytes, so look before parsing.
  if (!line.includes('"name":"Skill"') && !line.includes("<command-name>")) return [];
  const entry = parseLine(line);
  const content = isJson(entry?.message) ? entry.message.content : undefined;
  const at = entry?.timestamp;
  if (typeof at !== "string") return [];
  if (typeof content === "string") {
    const name =
      /^\s*<command-(?:name|message)>[\s\S]*?<command-name>\/?([^<\s]+)<|^\s*<command-name>\/?([^<\s]+)</.exec(
        content,
      );
    const command = name?.[1] ?? name?.[2];
    return command === undefined ? [] : [{ name: command, at, key: `${at}:${command}` }];
  }
  if (!Array.isArray(content)) return [];
  return content.flatMap((part): SkillUse[] => {
    if (!isJson(part) || part.type !== "tool_use" || part.name !== "Skill") return [];
    const name = isJson(part.input) ? part.input.skill : undefined;
    return typeof name === "string" && typeof part.id === "string"
      ? [{ name, at, key: part.id }]
      : [];
  });
}

/** Codex has no skill tool: it opens the skill's file with a command. */
export function codexSkillUses(line: string): SkillUse[] {
  if (!line.includes("SKILL.md") || !line.includes("_call")) return [];
  const entry = parseLine(line);
  const call = entry?.payload;
  if (!isJson(call) || typeof entry?.timestamp !== "string") return [];
  if (
    typeof call.type !== "string" ||
    !/^(?:function|custom_tool|local_shell)_call$/.test(call.type)
  ) {
    return [];
  }
  const at = entry.timestamp;
  const command = JSON.stringify(call.arguments ?? call.input ?? call.action ?? "");
  const names = new Set<string>();
  // Commands can hold megabytes, so look back only a little from each file name.
  for (
    let end = command.indexOf("SKILL.md");
    end !== -1;
    end = command.indexOf("SKILL.md", end + 1)
  ) {
    const name = /([A-Za-z0-9._:-]+)[\\/]{1,4}$/.exec(
      command.slice(Math.max(0, end - 200), end),
    )?.[1];
    if (name !== undefined) names.add(name);
  }
  // A command that opens many is a search through them.
  if (names.size > 3) return [];
  return [...names].map((name) => ({ name, at, key: `${String(call.call_id ?? at)}:${name}` }));
}

async function* recentLogs(directory: string, sinceMs: number): AsyncGenerator<string> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) yield* recentLogs(path, sinceMs);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const stat = await NodeFSP.stat(path).catch(() => null);
      if (stat && stat.mtimeMs >= sinceMs) yield path;
    }
  }
}

/** Counts skill runs in the chat logs that Claude Code and Codex keep on this machine. */
export async function countSkillUses(input: {
  readonly claudeDirectories: ReadonlyArray<string>;
  readonly codexDirectories: ReadonlyArray<string>;
  /** ISO time. */
  readonly since: string;
  readonly signal: AbortSignal;
}): Promise<SkillUsage[]> {
  const seen = new Set<string>();
  const byName = new Map<string, SkillUsage>();
  const { since } = input;
  const sinceMs = Date.parse(since);
  for (const [directories, usesIn] of [
    [input.claudeDirectories, claudeSkillUses],
    [input.codexDirectories, codexSkillUses],
  ] as const) {
    for (const directory of directories) {
      for await (const path of recentLogs(directory, sinceMs)) {
        const stream = NodeFS.createReadStream(path, { signal: input.signal });
        try {
          for await (const line of NodeReadline.createInterface({ input: stream })) {
            for (const { name, at, key } of usesIn(line)) {
              if (at < since || seen.has(key)) continue;
              seen.add(key);
              const held = byName.get(name);
              byName.set(name, {
                name,
                uses: (held?.uses ?? 0) + 1,
                lastUsedAt: held && held.lastUsedAt > at ? held.lastUsedAt : at,
              });
            }
          }
        } catch (error) {
          // One unreadable log should not hide the rest.
          if (input.signal.aborted) throw error;
        } finally {
          stream.destroy();
        }
      }
    }
  }
  return [...byName.values()].toSorted((left, right) => right.uses - left.uses);
}
