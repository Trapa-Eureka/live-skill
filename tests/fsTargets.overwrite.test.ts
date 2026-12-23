// What --force may destroy (guardrail 5, DESIGN §6 H1), and how readManifest fails on a
// manifest.json that is a named pipe or has broken syntax. Uses the real fs.
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/core/hash.js";
import type { AssembledFile, Manifest } from "../src/core/index.js";
import { readManifest, writeSkill } from "../src/adapters/fsTargets.js";

const files: AssembledFile[] = [{ path: "SKILL.md", content: "# Skill\n", estimatedTokens: 3 }];
const manifest: Manifest = {
  version: 1,
  createdAt: "2026-09-06T00:00:00.000Z",
  sourceFiles: [],
  sections: [],
  outputs: ["SKILL.md"],
  outputHashes: [{ path: "SKILL.md", sha256: sha256Hex("# Skill\n") }],
  gate: { skipped: true },
  goldenQa: [],
};

let dir: string;
let outDir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "live-skill-overwrite-")));
  outDir = join(dir, "out");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe.each([false, true])("writeSkill onto a non-directory (force: %s)", (force) => {
  it("refuses a regular file and leaves it untouched", async () => {
    await writeFile(outDir, "my notes");

    await expect(writeSkill(outDir, files, manifest, { force })).rejects.toMatchObject({
      kind: "not_a_directory",
    });

    expect(await readFile(outDir, "utf-8")).toBe("my notes");
    expect(await readdir(dir)).toEqual(["out"]);
  });

  it("refuses a link to a regular file and leaves both untouched", async () => {
    await writeFile(join(dir, "notes.txt"), "my notes");
    await symlink(join(dir, "notes.txt"), outDir);

    await expect(writeSkill(outDir, files, manifest, { force })).rejects.toMatchObject({
      kind: "not_a_directory",
    });

    expect(await readFile(join(dir, "notes.txt"), "utf-8")).toBe("my notes");
    expect((await lstat(outDir)).isSymbolicLink()).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["notes.txt", "out"]);
  });

  it("refuses a dangling link and keeps it", async () => {
    await symlink(join(dir, "nowhere"), outDir);

    await expect(writeSkill(outDir, files, manifest, { force })).rejects.toMatchObject({
      kind: "not_a_directory",
    });

    expect((await lstat(outDir)).isSymbolicLink()).toBe(true);
    expect(await readdir(dir)).toEqual(["out"]);
  });
});

describe("writeSkill --force only replaces a live-skill output", () => {
  const impostors: [string, string | undefined][] = [
    ["no manifest.json", undefined],
    ["another tool's manifest.json", JSON.stringify({ name: "web-app", version: 1 })],
    ["a manifest.json with broken syntax", "{ not json"],
  ];

  it.each(impostors)("refuses a folder with %s and keeps every file", async (_, content) => {
    await mkdir(join(outDir, "photos"), { recursive: true });
    await writeFile(join(outDir, "photos", "a.txt"), "keep me");
    if (content !== undefined) await writeFile(join(outDir, "manifest.json"), content);
    const before = (await readdir(outDir)).sort();

    await expect(writeSkill(outDir, files, manifest, { force: true })).rejects.toMatchObject({
      kind: "not_a_skill_dir",
      message: expect.stringMatching(/manifest\.json[\s\S]*Fix:/u) as unknown,
    });

    expect((await readdir(outDir)).sort()).toEqual(before);
    expect(await readFile(join(outDir, "photos", "a.txt"), "utf-8")).toBe("keep me");
    if (content !== undefined) {
      expect(await readFile(join(outDir, "manifest.json"), "utf-8")).toBe(content);
    }
    expect(await readdir(dir)).toEqual(["out"]);
  });

  it("refuses a link to a folder that is not a skill, keeping the folder and the link", async () => {
    const real = join(dir, "real");
    await mkdir(real);
    await writeFile(join(real, "a.txt"), "keep me");
    await symlink(real, outDir);

    await expect(writeSkill(outDir, files, manifest, { force: true })).rejects.toMatchObject({
      kind: "not_a_skill_dir",
    });

    expect(await readdir(real)).toEqual(["a.txt"]);
    expect((await lstat(outDir)).isSymbolicLink()).toBe(true);
  });

  it("still writes into an empty folder", async () => {
    await mkdir(outDir);
    await writeSkill(outDir, files, manifest, { force: true });
    expect(await readFile(join(outDir, "SKILL.md"), "utf-8")).toBe("# Skill\n");
  });
});

describe("readManifest failures", () => {
  it.skipIf(process.platform === "win32")(
    "refuses a named pipe instead of waiting for a writer",
    async () => {
      await mkdir(outDir);
      const pipe = join(outDir, "manifest.json");
      execFileSync("mkfifo", [pipe]);

      let timer: NodeJS.Timeout | undefined;
      const stuck = new Promise<string>((resolve) => {
        timer = setTimeout(() => {
          resolve("stuck");
        }, 1000);
      });
      const outcome = await Promise.race([readManifest(outDir).catch((e: unknown) => e), stuck]);
      clearTimeout(timer);
      // Release a blocked reader so that a regression fails instead of hanging the worker.
      if (outcome === "stuck") {
        await (await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK)).close();
      }

      expect(outcome).toMatchObject({ kind: "not_regular_file" });
    },
  );

  it("names the cause and the fix when manifest.json is not valid JSON", async () => {
    await mkdir(outDir);
    await writeFile(join(outDir, "manifest.json"), "{ not json");

    await expect(readManifest(outDir)).rejects.toThrow(
      /manifest\.json in ".*" is not valid JSON.*Fix:/u,
    );
  });
});
