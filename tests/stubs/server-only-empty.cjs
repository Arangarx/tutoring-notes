"use strict";

// Next's server graph treats `server-only` as an empty module. The Playwright
// worker loads server modules (erasure) outside the Next compiler, so it
// needs the same empty module. The dev server must not use this stub.
module.exports = {};
