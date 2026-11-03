import { spawn } from 'node:child_process';
/**
 * Open an authorize URL in the user's browser.
 *
 * Windows `start` is a cmd builtin. Its first quoted argument is the
 * window title, so the title is empty and the URL follows it. Node's
 * default argv quoting does not quote `&`, and cmd treats an unquoted
 * `&` as a command separator, which would truncate a query string. The
 * Windows command line is therefore passed verbatim with the URL quoted.
 */
export function browserLaunch(url, platform = process.platform) {
    if (platform === 'win32') {
        const quoted = `"${url.replace(/"/g, '')}"`;
        return {
            command: 'cmd.exe',
            args: ['/d', '/c', 'start', '""', quoted],
            windowsVerbatimArguments: true,
        };
    }
    if (platform === 'darwin')
        return { command: 'open', args: [url] };
    return { command: 'xdg-open', args: [url] };
}
export function openAuthorizeUrl(url, platform = process.platform) {
    const launch = browserLaunch(url, platform);
    const child = spawn(launch.command, launch.args, {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.on('error', () => { });
    child.unref();
}
