// Greenfork Co-op after the fixes (MODE=hardened). Same journey, its own stand-in
// port so it can run beside the fragile config:
//   node bin/deadtest.mjs run --config demo/deadtest.hardened.config.mjs

import { greenforkConfig } from './deadtest.config.mjs';

export default greenforkConfig({ name: 'Greenfork Co-op (hardened)', mode: 'hardened', providersPort: 4011 });
