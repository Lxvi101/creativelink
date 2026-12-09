// Imported first by the unit tests: keep the user's ~/.config/creativelink/config.json out of them.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.CREATIVELINK_TEST_KEEP_CONFIG) process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "creativelink-test-config-"));
