// Preloaded into the test process and fixture setup subprocesses. Any socket or
// DNS use is recorded to LEFTOVERS_NETWORK_LOG and fails immediately.
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import net from "node:net";

const log = process.env.LEFTOVERS_NETWORK_LOG;
function blocked(kind) {
  if (log) appendFileSync(log, `${kind}\n`);
  throw new Error(`Network access is disabled in the leftovers integration test (${kind}).`);
}
net.Socket.prototype.connect = function connect() { blocked("socket"); };
dns.lookup = function lookup() { blocked("dns"); };
dns.promises.lookup = async function lookup() { blocked("dns"); };
