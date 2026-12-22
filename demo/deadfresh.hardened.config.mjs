// Greenfork Co-op after the fixes (MODE=hardened). Same journey, its own stand-in
// port so it can run beside the fragile config:
//   node bin/deadfresh.mjs run --config demo/deadfresh.hardened.config.mjs

import { greenforkConfig } from './deadfresh.config.mjs';

export default greenforkConfig({ name: 'Greenfork Co-op (hardened)', mode: 'hardened', providersPort: 4011 });
