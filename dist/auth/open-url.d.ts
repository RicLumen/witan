export interface BrowserLaunch {
    command: string;
    args: string[];
    windowsVerbatimArguments?: boolean;
}
/**
 * Open an authorize URL in the user's browser.
 *
 * Windows `start` is a cmd builtin. Its first quoted argument is the
 * window title, so the title is empty and the URL follows it. Node's
 * default argv quoting does not quote `&`, and cmd treats an unquoted
 * `&` as a command separator, which would truncate a query string. The
 * Windows command line is therefore passed verbatim with the URL quoted.
 */
export declare function browserLaunch(url: string, platform?: NodeJS.Platform): BrowserLaunch;
export declare function openAuthorizeUrl(url: string, platform?: NodeJS.Platform): void;
