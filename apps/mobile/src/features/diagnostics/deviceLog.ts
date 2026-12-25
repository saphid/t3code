import { startDeviceLog } from "@t3tools/client-runtime/device-log";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { File, Paths } from "expo-file-system";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentShell } from "../../state/shell";

// The cache directory stays out of iCloud and Android backups.
const file = new File(Paths.cache, "device-log.txt");

startDeviceLog({
  storage: {
    read: () => (file.exists ? file.textSync() : undefined),
    write: (text) => file.write(text),
    remove: () => {
      if (file.exists) file.delete();
    },
  },
  app: `T3 Code ${Constants.expoConfig?.version ?? "0.0.0"} (${Application.nativeBuildVersion ?? "dev"}) ${Device.modelName} ${Device.osName} ${Device.osVersion}`,
  registry: appAtomRegistry,
  catalog: environmentCatalog,
  shellStateValueAtom: environmentShell.stateValueAtom,
});
