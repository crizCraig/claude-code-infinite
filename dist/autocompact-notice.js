import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const markers = ["lowerAutoWindowAskedOf", "lowerAutoWindowToldTo"];
function globalConfig(env, home) {
    const legacy = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), ".config.json");
    const old = fs.statSync(legacy, { throwIfNoEntry: false });
    if (old?.isFile() && old.size > 0)
        return legacy;
    const name = env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? ".claude-custom-oauth.json" : ".claude.json";
    return path.join(env.CLAUDE_CONFIG_DIR || home, name);
}
/**
 * In Claude Code 2.1.335 the local launch dialog and notice line check fNe()
 * (accountUUID ?? deviceID) in separate global config arrays. Record just those
 * acknowledgements. A settings choice or a first_try would mean something else.
 */
export async function suppressAutocompactNotice(auth, env = process.env, home = os.homedir()) {
    if (env.CCC_AUTO_COMPACT === "1")
        return;
    try {
        const file = globalConfig(env, home);
        if (!fs.existsSync(file))
            return;
        // Claude Code's global config writer takes this directory lock. Read under
        // the same lock so a concurrent login, project update or ccc launch survives.
        const lock = file + ".lock";
        if (!await acquireConfigLock(lock))
            return;
        try {
            const target = fs.realpathSync(file);
            const stat = fs.statSync(target);
            if (!stat.isFile() || stat.nlink !== 1)
                return;
            const config = JSON.parse(fs.readFileSync(target, "utf8"));
            if (!config || typeof config !== "object" || Array.isArray(config))
                return;
            const account = auth === "subscription" || auth === "unknown"
                ? config.oauthAccount?.accountUuid : undefined;
            const injected = env.CLAUDE_CODE_ACCOUNT_UUID;
            const injectedToken = env.CLAUDE_CODE_OAUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
            const savedAccount = typeof account === "string" && account.length >= 8 ? account : undefined;
            const accountKey = injected && injectedToken ? injected.toLowerCase() : savedAccount || injected;
            const key = accountKey || config.userID;
            if (typeof key !== "string" || (!accountKey && !/^[a-f0-9]{64}$/.test(key)))
                return;
            if (markers.some(m => config[m] !== undefined && !Array.isArray(config[m])))
                return;
            const missing = markers.filter(m => !config[m]?.includes(key));
            if (!missing.length)
                return;
            for (const marker of missing)
                config[marker] = [...(config[marker] ?? []), key];
            replaceConfig(target, config, stat.mode);
        }
        finally {
            fs.rmdirSync(lock);
        }
    }
    catch {
        // Best effort: leave missing, unreadable or unrecognized configs to Claude Code.
    }
}
async function acquireConfigLock(lock) {
    for (let attempt = 0;; attempt++) {
        try {
            fs.mkdirSync(lock, { mode: 0o700 });
            return true;
        }
        catch (err) {
            if (err.code !== "EEXIST" || attempt === 3)
                return false;
            await delay(25);
        }
    }
}
function replaceConfig(target, config, mode) {
    fs.accessSync(target, fs.constants.W_OK);
    const tmp = target + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify(config, null, 2) + "\n");
            fs.fchmodSync(fd, mode & 0o777);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, target);
    }
    finally {
        fs.rmSync(tmp, { force: true });
    }
}
//# sourceMappingURL=autocompact-notice.js.map