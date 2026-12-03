import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { suppressAutocompactNotice } from "../dist/autocompact-notice.js";

const accountUuid = "11111111-2222-3333-4444-555555555555";
const userID = "ab".repeat(32);

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccc-autocompact-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, file: path.join(home, ".claude.json") };
}

test("acknowledges only the current account's dialog and line, once", async t => {
  const { home, file } = fixture(t);
  const original = {
    userID, oauthAccount: { accountUuid }, lowerAutoWindowAskedOf: ["other", accountUuid],
    lowerAutoWindowToldTo: ["other"], lowerAutoWindowTriedOn: ["other"], projects: { existing: {} },
  };
  const settings = path.join(home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, '{"autoCompactWindow":1000000}');
  fs.writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
  await suppressAutocompactNotice("subscription", {}, home);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    ...original, lowerAutoWindowToldTo: ["other", accountUuid],
  });
  assert.equal(fs.readFileSync(settings, "utf8"), '{"autoCompactWindow":1000000}');
  const after = fs.statSync(file, { bigint: true });
  if (process.platform !== "win32") assert.equal(after.mode & 0o777n, 0o600n);
  await suppressAutocompactNotice("subscription", {}, home);
  assert.equal(fs.statSync(file, { bigint: true }).ino, after.ino);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, after.mtimeNs);
});

test("uses the device for API-key sessions and honors the selected config directory", async t => {
  const { home, file } = fixture(t);
  const dir = path.join(home, "profile");
  fs.mkdirSync(dir);
  const profile = path.join(dir, ".claude.json");
  fs.writeFileSync(file, "{}");
  const original = { userID, oauthAccount: { accountUuid } };
  fs.writeFileSync(profile, JSON.stringify(original));
  await suppressAutocompactNotice("api_key", { CLAUDE_CONFIG_DIR: dir }, home);
  assert.deepEqual(JSON.parse(fs.readFileSync(profile)), {
    ...original, lowerAutoWindowAskedOf: [userID], lowerAutoWindowToldTo: [userID],
  });
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});

test("uses the injected account for a session with its own OAuth token", async t => {
  const { home, file } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ userID, oauthAccount: { accountUuid } }));
  const injected = "aabbccdd-0000-1111-2222-333333333333";
  await suppressAutocompactNotice("subscription", {
    CLAUDE_CODE_OAUTH_TOKEN: "test", CLAUDE_CODE_ACCOUNT_UUID: injected.toUpperCase(),
  }, home);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).lowerAutoWindowAskedOf, [injected]);
});

test("the escape hatch, an unknown identity and unrecognized config leave the file intact", async t => {
  const { home, file } = fixture(t);
  await suppressAutocompactNotice("unknown", {}, home);
  assert.equal(fs.existsSync(file), false);
  for (const [env, contents] of [
    [{ CCC_AUTO_COMPACT: "1" }, JSON.stringify({ userID })],
    [{}, "{}"], [{}, "{invalid"], [{}, JSON.stringify({ userID: "invalid" })],
    [{}, JSON.stringify({ userID, lowerAutoWindowToldTo: "unexpected" })],
  ]) {
    fs.writeFileSync(file, contents);
    await suppressAutocompactNotice("unknown", env, home);
    assert.equal(fs.readFileSync(file, "utf8"), contents);
    assert.deepEqual(fs.readdirSync(home), [".claude.json"]);
  }
});

test("reads the latest config under Claude Code's lock", async t => {
  const { home, file } = fixture(t);
  const lock = file + ".lock";
  fs.writeFileSync(file, JSON.stringify({ userID }));
  fs.mkdirSync(lock);
  await suppressAutocompactNotice("subscription", {}, home);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { userID });
  const pending = suppressAutocompactNotice("subscription", {}, home);
  const updated = { userID, oauthAccount: { accountUuid } };
  fs.writeFileSync(file, JSON.stringify(updated));
  fs.rmdirSync(lock);
  await pending;
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    ...updated, lowerAutoWindowAskedOf: [accountUuid], lowerAutoWindowToldTo: [accountUuid],
  });
});

test("follows the active legacy config's symlink without replacing it", {
  skip: process.platform === "win32",
}, async t => {
  const { home, file } = fixture(t);
  fs.writeFileSync(file, "{}");
  const target = path.join(home, "managed-config");
  fs.writeFileSync(target, JSON.stringify({ userID }));
  const legacy = path.join(home, ".claude", ".config.json");
  fs.mkdirSync(path.dirname(legacy));
  fs.symlinkSync(target, legacy);
  await suppressAutocompactNotice("unknown", {}, home);
  assert.equal(fs.lstatSync(legacy).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(target)).lowerAutoWindowToldTo, [userID]);
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});
