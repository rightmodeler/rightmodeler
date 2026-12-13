import "./test-utils/hermetic-home.js";

import { sameVendorTable } from "./test-utils/same-vendor-table.js";

// The judge-selection table for one candidates' route, judge login and
// recorded vendor (exhaustive over the cells in test-utils/same-vendor-table.ts).
sameVendorTable("other-login", "claude-login", "judge");
