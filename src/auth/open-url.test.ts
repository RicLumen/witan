import { describe, expect, it } from 'vitest';
import { browserLaunch } from './open-url.js';

describe('browserLaunch', () => {
  it('uses cmd /c start with an empty title and a quoted URL on win32', () => {
    const url = 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=abc';
    expect(browserLaunch(url, 'win32')).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/c', 'start', '""', `"${url}"`],
      windowsVerbatimArguments: true,
    });
  });

  it('uses open on darwin and xdg-open on other POSIX platforms', () => {
    const url = 'https://example.com/auth';
    expect(browserLaunch(url, 'darwin')).toEqual({ command: 'open', args: [url] });
    expect(browserLaunch(url, 'linux')).toEqual({ command: 'xdg-open', args: [url] });
  });
});
