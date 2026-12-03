import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditMacosRelease } from "./macos-release-audit.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-recall-audit-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, "AgentRecall.app");
  await fs.mkdir(path.join(app, "Contents/Resources/app"), { recursive: true });
  return { app, resources: path.join(app, "Contents/Resources/app"), root };
}

async function symlinkFixture(t, target, link) {
  try {
    await fs.symlink(target, link, "file");
    return true;
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error?.code)) throw error;
    t.skip("This Windows environment does not permit creating file symlinks.");
    return false;
  }
}

test("symlink fixtures skip only Windows permission errors", async t => {
  const skip = t.mock.fn();
  const context = { skip };
  const symlink = t.mock.method(fs, "symlink", async () => {});
  assert.equal(await symlinkFixture(context, "target", "link"), true);
  assert.equal(skip.mock.callCount(), 0);

  for (const code of ["EPERM", "EACCES", "EIO", "ENOENT"]) {
    skip.mock.resetCalls();
    const error = Object.assign(new Error("synthetic symlink failure"), { code });
    symlink.mock.mockImplementation(async () => { throw error; });
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(code)) {
      assert.equal(await symlinkFixture(context, "target", "link"), false);
      assert.equal(skip.mock.callCount(), 1);
    } else {
      await assert.rejects(symlinkFixture(context, "target", "link"), actual => actual === error);
      assert.equal(skip.mock.callCount(), 0);
    }
  }
});

test("release audit counts bytes while preserving runtime assets", async t => {
  const { app, resources } = await fixture(t);
  await fs.writeFile(path.join(resources, "package.json"), "{}");
  const audit = await auditMacosRelease(app);
  assert.equal(audit.status, "PASS"); assert.equal(audit.sizes.total, 2); assert.equal(audit.files, 1);
});
test("release audit does not count internal symlink targets twice", async t => {
  const { app, resources } = await fixture(t);
  await fs.writeFile(path.join(resources, "package.json"), "{}");
  if (!await symlinkFixture(t, "package.json", path.join(resources, "manifest-link"))) return;
  const audit = await auditMacosRelease(app);
  assert.equal(audit.status, "PASS"); assert.equal(audit.sizes.total, 2); assert.equal(audit.files, 1);
});
test("release audit allows a different account whose name starts with the build user's name", async t => {
  const { app, resources } = await fixture(t);
  await fs.writeFile(path.join(resources, "example.d.ts"), `// PWD: '${os.userInfo().homedir}example/project'`);
  assert.equal((await auditMacosRelease(app)).status, "PASS");
});
test("release audit distinguishes bundled Claude build paths from the current CI workspace", async t => {
  const { app, resources } = await fixture(t);
  t.mock.method(os, "userInfo", () => ({ homedir: "/Users/runner" }));
  const upstream = "/Users/runner/work/apps/apps/packages/desktop/claude-swift/Sources/Example.swift";
  const cargo = "/Users/runner/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/example/src/lib.rs";
  const contents = `${"\0".repeat(1024 * 1024 - 20)}${upstream}\0${cargo}\0`;
  for (const file of [
    "@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
    "@anthropic-ai/claude-code-darwin-arm64/claude",
    "@anthropic-ai/claude-code/bin/claude.exe",
  ]) {
    const binary = path.join(resources, "node_modules", file);
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.writeFile(binary, contents);
    assert.equal((await auditMacosRelease(app)).status, "PASS");

    await fs.writeFile(binary, `${contents}/Users/runner/work/AgentRecall/AgentRecall/index.js\0`);
    await assert.rejects(auditMacosRelease(app), /Build-host home path in artifact/);
    await fs.writeFile(binary, `${contents}-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}`);
    await assert.rejects(auditMacosRelease(app), /Credential-like material in artifact/);
    await fs.unlink(binary);
  }
  await fs.writeFile(path.join(resources, "unexpected.js"), upstream);
  await assert.rejects(auditMacosRelease(app), /Build-host home path in artifact.*unexpected\.js/);
});
for (const [name, file, text] of [
  ["environment file", ".env", "SYNTHETIC=1"],
  ["source map", "index.js.map", "{}"],
  ["private-key material", "key.txt", "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(64)],
  ["build-host path", "index.js", os.userInfo().homedir + "/synthetic-source.js"],
  ["bare build-host path", "example.txt", os.userInfo().homedir],
]) test(`release audit rejects ${name}`, async t => {
  const { app, resources } = await fixture(t);
  await fs.writeFile(path.join(resources, file), text);
  await assert.rejects(auditMacosRelease(app), /Unwanted release content|Credential-like material|Build-host home path/);
});
test("release audit rejects a link outside the app", async t => {
  const { app, resources, root } = await fixture(t);
  await fs.writeFile(path.join(root, "outside"), "synthetic");
  if (!await symlinkFixture(t, path.join(root, "outside"), path.join(resources, "escape"))) return;
  await assert.rejects(auditMacosRelease(app), /escapes app/);
});
