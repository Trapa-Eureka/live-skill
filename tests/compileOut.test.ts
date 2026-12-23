// An unusable --out is refused before the first LLM call (DESIGN §6 H2). The real adapter and a
// scratch directory are used; only the LLM is scripted (guardrail 3).
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExtractors } from "../src/adapters/extractors/index.js";
import {
  checkOutDir,
  collectInputFiles,
  readSourceFiles,
  resolveTargetDir,
  tempSkillDir,
  writeSkill,
} from "../src/adapters/fsTargets.js";
import { runCompile } from "../src/cli/compile.js";
import { loadConfig, trackCost, type Manifest } from "../src/core/index.js";
import { script } from "../src/mocks/scriptedLlm.js";

let root: string;
let input: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "live-skill-outcheck-")));
  input = join(root, "manual.md");
  await writeFile(input, "# Mounting\n\nMount the unit on a flat surface.\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function run(out: string, force: boolean) {
  const lines: string[] = [];
  const tracked = trackCost(script().build());
  const code = await runCompile(
    { paths: [input], out, target: "claude", noGate: true, force },
    {
      out: (l) => lines.push(l),
      collectInputFiles,
      readSourceFiles,
      extractors: createExtractors(),
      llm: tracked.llm,
      clock: { now: () => new Date("2026-12-23T00:00:00.000Z") },
      config: loadConfig({}),
      resolveTargetDir,
      tempSkillDir,
      checkOutDir,
      writeSkill,
    },
  );
  return { code, calls: tracked.summary().calls, output: lines.join("\n") };
}

async function notes(): Promise<string> {
  const dir = join(root, "notes");
  await mkdir(dir);
  await writeFile(join(dir, "todo.txt"), "keep me");
  return dir;
}

describe("compile --out: refused before any LLM call", () => {
  it.each([false, true])("a regular file (force=%s)", async (force) => {
    const file = join(root, "report.txt");
    await writeFile(file, "keep me");
    for (const out of [file, `${file}/`]) {
      const result = await run(out, force);
      expect(result).toMatchObject({ code: 1, calls: 0 });
      expect(result.output).toContain("is not a directory");
      expect(result.output).toContain("Fix:");
    }
    expect(await readFile(file, "utf-8")).toBe("keep me");
  });

  it("a non-empty folder without --force", async () => {
    const result = await run(await notes(), false);
    expect(result).toMatchObject({ code: 1, calls: 0 });
    expect(result.output).toContain("already exists and is not empty");
  });

  it("a folder that is not a skill, with --force", async () => {
    const dir = await notes();
    const result = await run(dir, true);
    expect(result).toMatchObject({ code: 1, calls: 0 });
    expect(result.output).toContain("no readable live-skill manifest.json");
    expect(await readFile(join(dir, "todo.txt"), "utf-8")).toBe("keep me");
  });

  it.each([["skill"], ["a/b/skill"]])("a path below a file (%s)", async (below) => {
    const file = join(root, "report.txt");
    await writeFile(file, "keep me");
    const result = await run(join(file, below), false);
    expect(result).toMatchObject({ code: 1, calls: 0 });
    expect(result.output).toContain(`"${file}" is not a directory`);
    expect(result.output).toContain("Fix:");
  });

  it("a dangling link, and a path below one", async () => {
    const link = join(root, "dangling");
    await symlink(join(root, "nowhere"), link);
    for (const out of [link, join(link, "skill")]) {
      const result = await run(out, true);
      expect(result).toMatchObject({ code: 1, calls: 0 });
      expect(result.output).toContain("Fix:");
    }
  });

  it("an empty string", async () => {
    const result = await run("", true);
    expect(result).toMatchObject({ code: 1, calls: 0 });
    expect(result.output).toContain("--out is empty");
  });
});

describe("checkOutDir: usable paths", () => {
  it("accepts a missing path without creating anything, and an empty folder", async () => {
    await checkOutDir(join(root, "new", "skill"), false);
    await expect(lstat(join(root, "new"))).rejects.toThrow();
    const empty = join(root, "empty");
    await mkdir(empty);
    await checkOutDir(empty, false);
  });

  it("accepts an existing skill with --force only", async () => {
    const skill = join(root, "skill");
    const manifest: Manifest = {
      version: 1,
      createdAt: "2026-12-23T00:00:00.000Z",
      sourceFiles: [],
      sections: [],
      outputs: [],
      outputHashes: [],
      goldenQa: [],
      gate: { skipped: true },
    };
    await writeSkill(skill, [], manifest);
    await checkOutDir(skill, true);
    await expect(checkOutDir(skill, false)).rejects.toThrow("already exists");
  });
});

// join() would collapse "..", so these paths are concatenated: the OS follows a link before "..".
describe('checkOutDir: ".." and links are resolved the way the write resolves them', () => {
  async function linked(): Promise<string> {
    await mkdir(join(root, "a", "b"), { recursive: true });
    await symlink(join(root, "a", "b"), join(root, "link"));
    return `${root}/link/..`;
  }
  async function fill(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "keep.txt"), "keep me");
  }

  it('refuses a path through a file followed by ".."', async () => {
    await writeFile(join(root, "f"), "keep me");
    await expect(checkOutDir(`${root}/f/../x`, false)).rejects.toMatchObject({
      kind: "not_a_directory",
    });
  });

  it('refuses a non-empty folder reached through a link and ".."', async () => {
    const up = await linked();
    await fill(join(root, "a", "busy"));
    await expect(checkOutDir(`${up}/busy`, false)).rejects.toMatchObject({
      kind: "already_exists",
    });
  });

  it("does not refuse a free path because of the folder the text suggests", async () => {
    const up = await linked();
    await fill(join(root, "busy"));
    await checkOutDir(`${up}/busy`, false);
  });

  it('refuses a non-empty folder reached through a missing folder and ".."', async () => {
    await fill(join(root, "busy"));
    await expect(checkOutDir(`${root}/missing/../busy`, false)).rejects.toMatchObject({
      kind: "already_exists",
    });
    await expect(lstat(join(root, "missing"))).rejects.toThrow();
  });

  it("accepts a link to an empty folder", async () => {
    await mkdir(join(root, "empty"));
    await symlink(join(root, "empty"), join(root, "to-empty"));
    await checkOutDir(join(root, "to-empty"), false);
  });
});

describe("writeSkill: a path below a file", () => {
  it("reports the cause and the fix (the default target has no earlier check)", async () => {
    const file = join(root, "report.txt");
    await writeFile(file, "keep me");
    const manifest: Manifest = {
      version: 1,
      createdAt: "2026-12-23T00:00:00.000Z",
      sourceFiles: [],
      sections: [],
      outputs: [],
      outputHashes: [],
      goldenQa: [],
      gate: { skipped: true },
    };
    await expect(writeSkill(join(file, "skill"), [], manifest)).rejects.toMatchObject({
      kind: "not_a_directory",
    });
  });
});
