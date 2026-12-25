'use strict';

/**
 * Makes a test server that names no address listen on 127.0.0.1 only (issue #2295).
 *
 * `listen(0)` binds every address. On macOS the kernel may then hand out a port that
 * another program already holds on 127.0.0.1, and that program, not the test's server,
 * gets every request sent to 127.0.0.1:<port>. Supertest calls `listen(0)` for each
 * request to an app that is not listening yet, so any suite could meet a stranger.
 * With 127.0.0.1 the kernel picks a port that is free there, and a taken port fails
 * with EADDRINUSE.
 *
 * Runs in every Jest test file (`setupFiles`) and, through `node --require`, in the app
 * that the OIDC suite starts as a child process. A server that names an address, a file
 * descriptor or a socket path is left alone.
 *
 * Why Node's internal `_listen2`: supertest reads the port right after `listen(0)`, and
 * `listen(0, '127.0.0.1')` binds only on a later tick. If a Node release stops using it,
 * test/unit/listen-on-loopback.spec.ts fails.
 */
const net = require('node:net');

const MARK = Symbol.for('campfire.test.listenOnLoopback');
const original = net.Server.prototype._listen2;

// Jest gives all test files of one worker the same `net` module: patch it once.
if (!original[MARK]) {
  const listenOnLoopback = function (address, port, addressType, backlog, fd, flags) {
    // `port` is -1 for a socket path or a ready-made handle, and null for a file descriptor.
    if (address === null && typeof port === 'number' && port >= 0) {
      return original.call(this, '127.0.0.1', port, 4, backlog, fd, flags);
    }
    return original.call(this, address, port, addressType, backlog, fd, flags);
  };
  listenOnLoopback[MARK] = true;
  net.Server.prototype._listen2 = listenOnLoopback;
}
