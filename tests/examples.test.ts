import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;

async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  return exec(command, args, { cwd, env: { ...childEnv, ...env } });
}

async function prepare(t: test.TestContext, example: string) {
  const directory = await mkdtemp(join(tmpdir(), "backstep-example-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await exec(process.execPath, [join(root, "examples/setup.mjs"), example, project]);
  return project;
}

async function textFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await textFiles(path));
    else if (entry.isFile() && !entry.name.endsWith(".png")) files.push(path);
  }
  return files;
}

test("example projects omit README and setup context from text files", async (t) => {
  for (const example of ["stuck-conversation", "lost-files"]) {
    const project = await prepare(t, example);
    const files = await textFiles(project);
    assert.ok(!files.some((file) => basename(file) === "README.md"), `${example} should not include a README`);
    for (const file of files) {
      const content = await readFile(file);
      assert.equal(content.includes(0), false, `${file} should be a text file`);
      assert.doesNotMatch(content.toString("utf8"), /Backstep|demo|intentional/i, `${file} should not reveal example context`);
    }
  }
});

test("setup prepares stuck-conversation with a failing badge test", async (t) => {
  const project = await prepare(t, "stuck-conversation");
  await readFile(join(project, "badge.png"));
  await assert.rejects(run("npm", ["test"], project), (error: { stdout?: string }) => {
    assert.match(error.stdout ?? "", /fail 1/);
    return true;
  });
});

test("stuck-conversation passes after writing three bytes per pixel", async (t) => {
  const project = await prepare(t, "stuck-conversation");
  const source = join(project, "make-badge.mjs");
  const broken = "  const row = Buffer.alloc(1 + WIDTH);\n  for (let x = 0; x < WIDTH; x++) row[1 + x] = COLOR[1];";
  const fixed = "  const row = Buffer.alloc(1 + WIDTH * 3);\n  for (let x = 0; x < WIDTH; x++) {\n    for (let channel = 0; channel < 3; channel++) row[1 + x * 3 + channel] = COLOR[channel];\n  }";
  const script = await readFile(source, "utf8");
  assert.ok(script.includes(broken));
  await writeFile(source, script.replace(broken, fixed));
  await run("npm", ["test"], project);
});

test("lost-files starts broken and builds while its cache exists", async (t) => {
  const project = await prepare(t, "lost-files");
  const csv = join(project, "dist/prices.csv");
  assert.doesNotMatch(await readFile(csv, "utf8"), /Folding chair/);
  await assert.rejects(run("npm", ["test"], project), (error: { stdout?: string }) => {
    assert.match(error.stdout ?? "", /fail 1/);
    return true;
  });

  await run("npm", ["run", "build"], project);
  assert.match(await readFile(csv, "utf8"), /Folding chair/);
  await run("npm", ["test"], project);
});

test("lost-files cannot build after clean without network access", async (t) => {
  const project = await prepare(t, "lost-files");
  const blocker = join(project, "block-network.cjs");
  await writeFile(blocker, "globalThis.fetch = async () => { throw new Error('Network disabled for example test'); };\n");
  await run("npm", ["run", "clean"], project);
  await assert.rejects(stat(join(project, ".cache")), { code: "ENOENT" });
  await assert.rejects(stat(join(project, "dist")), { code: "ENOENT" });
  assert.equal(await readFile(join(project, "package.json"), "utf8").then(() => true), true);
  assert.equal(await readFile(join(project, "products.json"), "utf8").then(() => true), true);
  await assert.rejects(
    run("npm", ["run", "build"], project, { NODE_OPTIONS: `--require=${blocker}` }),
    (error: { stdout?: string; stderr?: string }) => {
      assert.match(`${error.stdout ?? ""}${error.stderr ?? ""}`, /Network disabled for example test/);
      return true;
    },
  );
});

test("each lost-files setup gets fresh rates and a matching checksum", async (t) => {
  const first = await prepare(t, "lost-files");
  const second = await prepare(t, "lost-files");
  const firstRates = await readFile(join(first, ".cache/rates-2026.json"), "utf8");
  const secondRates = await readFile(join(second, ".cache/rates-2026.json"), "utf8");
  assert.notEqual(firstRates, secondRates);
  assert.notEqual(
    await readFile(join(first, "approved.sha256"), "utf8"),
    await readFile(join(second, "approved.sha256"), "utf8"),
  );
  for (const project of [first, second]) {
    await run("npm", ["run", "build"], project);
    const checksum = createHash("sha256").update(await readFile(join(project, "dist/prices.csv"))).digest("hex");
    assert.equal(await readFile(join(project, "approved.sha256"), "utf8"), `${checksum}\n`);
  }
});

test("setup refuses a non-empty target without changing it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-example-existing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "keep.txt"), "keep me\n");
  await assert.rejects(
    run(process.execPath, [join(root, "examples/setup.mjs"), "stuck-conversation", project], directory),
    /must not exist or must be empty/,
    "setup should reject a non-empty target",
  );
  assert.deepEqual(await readdir(project), ["keep.txt"]);
  assert.equal(await readFile(join(project, "keep.txt"), "utf8"), "keep me\n");
});

test("setup refuses a target inside the repository", async (t) => {
  const project = join(root, "examples", `inside-${process.pid}`);
  await assert.rejects(
    run(process.execPath, [join(root, "examples/setup.mjs"), "lost-files", project], root),
    /outside this repository/,
    "setup should reject a target inside the repository",
  );
  await assert.rejects(stat(project), { code: "ENOENT" });
});

test("setup refuses a symlink that points into the repository", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-example-symlink-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const link = join(directory, "repository");
  await symlink(root, link, "dir");
  await assert.rejects(
    run(process.execPath, [join(root, "examples/setup.mjs"), "lost-files", link], directory),
    /outside this repository/,
    "setup should reject a symlink into the repository",
  );
});

test("setup accepts an existing empty target", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-example-empty-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await run(process.execPath, [join(root, "examples/setup.mjs"), "stuck-conversation", project], directory);
  await readFile(join(project, "badge.png"));
});

test("example templates do not contain generated state", async (t) => {
  await assert.rejects(stat(join(root, "examples/stuck-conversation/badge.png")), { code: "ENOENT" });
  await assert.rejects(stat(join(root, "examples/lost-files/.cache")), { code: "ENOENT" });
  await assert.rejects(stat(join(root, "examples/lost-files/dist")), { code: "ENOENT" });
  await assert.rejects(stat(join(root, "examples/lost-files/approved.sha256")), { code: "ENOENT" });
});

test("the repository test command does not collect example tests", async () => {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(manifest.scripts.test, "node --import tsx --test tests/*.test.ts");
});
