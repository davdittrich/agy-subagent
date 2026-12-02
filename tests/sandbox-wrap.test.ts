import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as routing from "../src/routing.js";

const { autofsTopLevelMounts, resolveAcpCmd } = routing;

const MOUNTINFO = [
  "25 1 259:3 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p3 rw",
  "30 25 0:25 / /proc/sys/fs/binfmt_misc rw,relatime shared:9 - autofs systemd-1 rw,fd=44",
  "61 25 0:44 / /media rw,relatime shared:30 - autofs systemd-1 rw,fd=75",
  "62 25 0:45 / /tmp rw,nosuid shared:31 - tmpfs tmpfs rw",
  "63 25 0:46 / /with\\040space rw shared:32 - autofs systemd-1 rw",
  "64 25 0:47 / /srv/data rw - autofs systemd-1 rw",
].join("\n");
const NO_AUTOFS = MOUNTINFO.split("\n").slice(0, 1).concat(MOUNTINFO.split("\n")[3]!).join("\n");
const DEFAULT = ["agy", "acp", "--sandbox"];

describe("sandbox autofs wrapping", () => {
  it("wraps the default command with bwrap only for a top-level autofs mount", () => {
    assert.deepEqual(autofsTopLevelMounts(MOUNTINFO), ["/media", "/with space"]);
    assert.deepEqual(autofsTopLevelMounts(NO_AUTOFS), []);
    assert.deepEqual(autofsTopLevelMounts(""), []);

    const wrapped = [
      "bwrap", "--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc",
      "--die-with-parent", "--tmpfs", "/media", "--tmpfs", "/with space", ...DEFAULT,
    ];
    assert.deepEqual(resolveAcpCmd(undefined, MOUNTINFO, true), { ok: true, cmd: wrapped });
    assert.deepEqual(resolveAcpCmd("  ", MOUNTINFO, true), { ok: true, cmd: wrapped });

    assert.deepEqual(resolveAcpCmd(undefined, MOUNTINFO, false), { ok: true, cmd: DEFAULT });
    assert.deepEqual(resolveAcpCmd(undefined, NO_AUTOFS, true), { ok: true, cmd: DEFAULT });
    assert.deepEqual(resolveAcpCmd(undefined, "", true), { ok: true, cmd: DEFAULT });

    const own = JSON.stringify(["agy", "acp"]);
    assert.deepEqual(resolveAcpCmd(own, MOUNTINFO, true), { ok: true, cmd: ["agy", "acp"] });
    assert.equal(resolveAcpCmd("not json", MOUNTINFO, true).ok, false);
  });
});
