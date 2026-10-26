/**
 * Loopback HTTP entry for the forwarding core.
 *
 * The sandboxed CLI (or any local HTTP caller) talks here; credentials
 * never enter the caller's environment. Errors carry a fixed code only —
 * upstream messages are never echoed to the caller.
 */
import { createServer } from 'node:http';
import { AuthError } from '../auth/errors.js';
import { createForwarder, GatewayError } from './forwarder.js';
export async function startGatewayProxy(options) {
    const forward = createForwarder(options);
    const server = createServer((req, res) => {
        // No caller signal: IncomingMessage 'close' fires on normal request
        // completion too, so wiring it to an abort would kill in-flight
        // upstream calls. A client that goes away mid-response is handled
        // below by destroying the upstream body stream instead.
        forward({
            method: req.method,
            path: req.url ?? '/',
            headers: req.headers,
            body: req,
        }).then(async (gw) => {
            res.writeHead(gw.status, gw.headers);
            res.on('close', () => { gw.body.destroy(); });
            gw.body.pipe(res);
        }, (err) => {
            if (res.headersSent) {
                res.end();
                return;
            }
            if (err instanceof GatewayError) {
                res.writeHead(err.status, { 'content-type': 'text/plain' });
                res.end(`gateway error: ${err.code}`);
                return;
            }
            if (err instanceof AuthError) {
                res.writeHead(502, { 'content-type': 'text/plain' });
                res.end(`gateway auth error: ${err.code}`);
                return;
            }
            res.writeHead(502, { 'content-type': 'text/plain' });
            res.end('gateway error: upstream_error');
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string')
        throw new Error('gateway proxy failed to bind loopback');
    return {
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    };
}
