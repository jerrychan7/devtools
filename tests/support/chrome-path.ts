// Which Chrome the tests drive: the one CI pins, so comparisons with Chrome agree with CI's.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Chrome for Testing's folder and executable for this platform, as `@puppeteer/browsers` installs it. */
function testingBuild(): [string, string] | undefined {
  const { platform, arch } = process;
  if (platform === 'darwin') {
    const app = 'Google Chrome for Testing';
    const [folder, dir] = arch === 'arm64' ? ['mac_arm', 'chrome-mac-arm64'] : ['mac_x64', 'chrome-mac-x64'];
    return [folder, `${dir}/${app}.app/Contents/MacOS/${app}`];
  }
  if (platform === 'linux' && arch === 'x64') return ['linux64', 'chrome-linux64/chrome'];
  if (platform === 'win32' && arch === 'x64') return ['win64', 'chrome-win64/chrome.exe'];
  return undefined;
}

/**
 * `CHROME_PATH` if set; else the Chrome for Testing of the version the frontend is built from
 * (`packages/devtools-frontend/package.json`'s `chrome`), where CI's install step puts it
 * (`~/.cache/chrome-for-testing`); else, on macOS, the installed Google Chrome.
 */
export function chromePath(): string {
  const set = process.env['CHROME_PATH'];
  if (set) return set;
  const build = testingBuild();
  if (build) {
    const manifest = new URL('../../packages/devtools-frontend/package.json', import.meta.url);
    const { chrome } = JSON.parse(readFileSync(manifest, 'utf8')) as { chrome?: string };
    if (chrome) {
      const [platform, executable] = build;
      const file = path.join(homedir(), '.cache/chrome-for-testing/chrome', `${platform}-${chrome}`, executable);
      if (existsSync(file)) return file;
    }
  }
  if (process.platform === 'darwin') return SYSTEM_CHROME;
  throw new Error(
    'No Chrome for the tests: set CHROME_PATH, or install Chrome for Testing into ~/.cache/chrome-for-testing (see DEV.md)'
  );
}
