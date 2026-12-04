import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as routing from "../src/routing.js";

const { autofsTopLevelMounts, resolveAcpCmd, isUnder, hidesCwd } = routing;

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

    const wrapped = (...hidden: string[]) => [
      "bwrap", "--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc",
      "--die-with-parent", ...hidden.flatMap((m) => ["--tmpfs", m]), ...DEFAULT,
    ];
    const mi = () => MOUNTINFO;
    const yes = () => true;
    const both = wrapped("/media", "/with space");
    const bothHidden = ["/media", "/with space"];
    assert.deepEqual(resolveAcpCmd(undefined, mi, yes, []), { ok: true, cmd: both, hidden: bothHidden });
    assert.deepEqual(resolveAcpCmd("  ", mi, yes, []), { ok: true, cmd: both, hidden: bothHidden });

    assert.deepEqual(resolveAcpCmd(undefined, mi, () => false, []), { ok: true, cmd: DEFAULT, hidden: [] });
    assert.deepEqual(resolveAcpCmd(undefined, () => NO_AUTOFS, yes, []), { ok: true, cmd: DEFAULT, hidden: [] });
    assert.deepEqual(resolveAcpCmd(undefined, () => "", yes, []), { ok: true, cmd: DEFAULT, hidden: [] });

    // A mount that holds the session cwd or HOME stays visible; hiding it would remove them.
    assert.deepEqual(resolveAcpCmd(undefined, mi, yes, ["/media/share/proj", "/home/dd"]), {
      ok: true,
      cmd: wrapped("/with space"),
      hidden: ["/with space"],
    });
    assert.deepEqual(resolveAcpCmd(undefined, mi, yes, ["/media", "/with space/x"]), {
      ok: true,
      cmd: DEFAULT,
      hidden: [],
    });
    assert.deepEqual(resolveAcpCmd(undefined, mi, yes, ["/mediafoo"]), { ok: true, cmd: both, hidden: bothHidden });

    // A user-set command is never wrapped, and nothing is read or probed for it.
    let calls = 0;
    const spy = <T>(v: T) => () => (calls += 1, v);
    const own = JSON.stringify(["agy", "acp"]);
    assert.deepEqual(resolveAcpCmd(own, spy(MOUNTINFO), spy(true), []), {
      ok: true,
      cmd: ["agy", "acp"],
      hidden: [],
    });
    assert.equal(calls, 0);
    assert.equal(resolveAcpCmd("not json", mi, yes, []).ok, false);
  });

  it("isUnder matches the path or a child, never a name prefix", () => {
    assert.equal(isUnder("/media", "/media"), true);
    assert.equal(isUnder("/media/nas/r", "/media"), true);
    assert.equal(isUnder("/mediafoo", "/media"), false);
    assert.equal(isUnder("/home/u/r", "/media"), false);
  });

  it("a child may serve a cwd unless a mount it hides contains that cwd", () => {
    assert.equal(hidesCwd(["/media"], "/media/nas/r"), true);
    assert.equal(hidesCwd(["/media", "/srv"], "/home/u/r"), false);
    assert.equal(hidesCwd([], "/media/nas/r"), false);
  });
});
