import { startDeviceLog } from "@t3tools/client-runtime/device-log";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog, environmentShell } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";

const FILE = "device-log.txt";

startDeviceLog({
  storage: {
    read: () => t3Platform().readCacheFileSync(FILE),
    write: (text) => t3Platform().writeCacheFile(FILE, text),
    remove: () => t3Platform().removeCacheFiles(FILE),
  },
  app: `T3 Code ${t3Platform().appVersion()} ${Platform.OS}`,
  registry: appAtomRegistry,
  catalog: environmentCatalog,
  shellStateValueAtom: environmentShell.stateValueAtom,
});
