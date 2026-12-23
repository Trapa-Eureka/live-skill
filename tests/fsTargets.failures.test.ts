// Failure paths of the fs adapter: what survives on disk when the --force swap breaks halfway
// (guardrail 5, DESIGN §6 A3), and refusal of things that are not regular files (A2). The real fs is
// used; only mkdtemp and rename are wrapped so that a chosen step can be made to fail.
import { execFileSync } from "node:child_process";
import type * as FsPromises from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/core/hash.js";
import type { AssembledFile, Manifest } from "../src/core/index.js";
import { collectInputFiles, readSourceFile, writeSkill } from "../src/adapters/fsTargets.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp), rename: vi.fn(actual.rename) };
});

const { mkdtemp: realMkdtemp, rename: realRename } =
  await vi.importActual<typeof FsPromises>("node:fs/promises");

const generation = (content: string): AssembledFile[] => [
  { path: "SKILL.md", content, estimatedTokens: 2 },
];
const manifestFor = (files: readonly AssembledFile[]): Manifest => ({
  version: 1,
  createdAt: "2026-09-06T00:00:00.000Z",
  sourceFiles: [],
  sections: [],
  outputs: files.map((f) => f.path),
  outputHashes: files.map((f) => ({ path: f.path, sha256: sha256Hex(f.content) })),
  gate: { skipped: true },
  goldenQa: [],
});
const v1 = generation("# v1\n");
const v2 = generation("# v2\n");

const fsError = (code: string): Error => Object.assign(new Error(`injected ${code}`), { code });
const isStaging = (path: unknown): boolean => String(path).includes(".live-skill-staging-");
const isOld = (path: unknown): boolean => String(path).includes(".live-skill-old-");

let dir: string;
let outDir: string;

beforeEach(async () => {
  vi.mocked(mkdtemp).mockReset().mockImplementation(realMkdtemp);
  vi.mocked(rename).mockReset().mockImplementation(realRename);
  dir = await realpath(await mkdtemp(join(tmpdir(), "live-skill-fsfail-")));
  outDir = join(dir, "skill");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const skillText = (root: string): Promise<string> => readFile(join(root, "SKILL.md"), "utf-8");

describe("writeSkill: a failing swap never loses the previous generation", () => {
  it("restores the previous generation when moving staging into place fails", async () => {
    await writeSkill(outDir, v1, manifestFor(v1));
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (isStaging(from)) throw fsError("EIO");
      await realRename(from, to);
    });

    await expect(writeSkill(outDir, v2, manifestFor(v2), { force: true })).rejects.toMatchObject({
      code: "EIO",
    });

    expect(await skillText(outDir)).toBe("# v1\n");
    expect(await readdir(dir)).toEqual(["skill"]); // no staging or old directory left behind
  });

  it("leaves the previous generation in place when it cannot be moved aside", async () => {
    await writeSkill(outDir, v1, manifestFor(v1));
    vi.mocked(rename).mockRejectedValueOnce(fsError("EACCES"));

    await expect(writeSkill(outDir, v2, manifestFor(v2), { force: true })).rejects.toMatchObject({
      code: "EACCES",
    });

    expect(await skillText(outDir)).toBe("# v1\n");
    expect(await readdir(dir)).toEqual(["skill"]);
  });

  it("keeps the previous generation on disk under its .old name when the restore fails too", async () => {
    await writeSkill(outDir, v1, manifestFor(v1));
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (isStaging(from)) throw fsError("EIO");
      if (isOld(from)) throw fsError("EBUSY"); // the restore: its error must not replace the first
      await realRename(from, to);
    });

    await expect(writeSkill(outDir, v2, manifestFor(v2), { force: true })).rejects.toMatchObject({
      code: "EIO",
    });

    const left = await readdir(dir);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/^\.skill\.live-skill-old-[0-9a-f]{12}$/u);
    expect(await skillText(join(dir, left[0] ?? ""))).toBe("# v1\n");
  });

  it.each([
    ["a regular file", "not_a_directory"],
    ["a folder that is not a skill", "not_a_skill_dir"],
  ])("with --force, refuses when the target turns into %s during staging", async (_, kind) => {
    await writeSkill(outDir, v1, manifestFor(v1));
    const theirs = kind === "not_a_directory" ? outDir : join(outDir, "theirs.md");
    vi.mocked(mkdtemp).mockImplementationOnce(async (prefix) => {
      // Another writer replaces the target after the early check.
      await rm(outDir, { recursive: true });
      if (theirs !== outDir) await mkdir(outDir);
      await writeFile(theirs, "keep me");
      return realMkdtemp(prefix);
    });

    await expect(writeSkill(outDir, v2, manifestFor(v2), { force: true })).rejects.toMatchObject({
      kind,
    });

    expect(await readFile(theirs, "utf-8")).toBe("keep me");
    expect(await readdir(dir)).toEqual(["skill"]);
  });

  it("without --force, refuses when the directory fills up after the early check", async () => {
    vi.mocked(rename).mockImplementation(async (from, to) => {
      // Another writer wins the race between the emptiness check and the swap.
      await mkdir(String(to));
      await writeFile(join(String(to), "theirs.md"), "keep me");
      await realRename(from, to);
    });

    await expect(writeSkill(outDir, v1, manifestFor(v1))).rejects.toMatchObject({
      kind: "already_exists",
    });

    expect(await readdir(outDir)).toEqual(["theirs.md"]);
    expect(await readFile(join(outDir, "theirs.md"), "utf-8")).toBe("keep me");
    expect(await readdir(dir)).toEqual([basename(outDir)]);
  });

  it.each(["EPERM", "EEXIST", "ENOTEMPTY"])(
    "removes an empty target and retries when rename over it fails with %s",
    async (code) => {
      await mkdir(outDir);
      let targetAtRetry: string[] | undefined;
      vi.mocked(rename)
        .mockRejectedValueOnce(fsError(code))
        .mockImplementationOnce(async (from, to) => {
          targetAtRetry = await readdir(dir);
          await realRename(from, to);
        });

      await writeSkill(outDir, v1, manifestFor(v1));

      expect(targetAtRetry).not.toContain("skill"); // the empty directory was removed first
      expect(await skillText(outDir)).toBe("# v1\n");
      expect(await readdir(dir)).toEqual(["skill"]);
    },
  );

  it("reports the original rename error when there is no target directory to clear", async () => {
    vi.mocked(rename).mockRejectedValueOnce(fsError("EPERM"));

    await expect(writeSkill(outDir, v1, manifestFor(v1))).rejects.toMatchObject({ code: "EPERM" });

    expect(await readdir(dir)).toEqual([]);
  });
});

describe("non-regular files are refused (A2)", () => {
  it.skipIf(process.platform === "win32")(
    "refuses a named pipe inside an input folder without opening it",
    async () => {
      await writeFile(join(dir, "a.md"), "a");
      execFileSync("mkfifo", [join(dir, "pipe.md")]);

      await expect(collectInputFiles([dir])).rejects.toMatchObject({ kind: "not_regular_file" });
    },
  );

  it("refuses to read a directory as a source file", async () => {
    await expect(readSourceFile(dir)).rejects.toMatchObject({ kind: "not_regular_file" });
  });
});
