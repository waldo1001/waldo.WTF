// Opens a URL in the user's browser. Injected into MsalAuthClient so tests
// never spawn a process. Rejects when the browser cannot be started; callers
// must treat that as non-fatal because the URL is also printed.
export type BrowserOpener = (url: string) => Promise<void>;

/* v8 ignore start -- spawns the OS browser launcher; verified via manual smoke @preserve */
const BROWSER_LAUNCHERS: Readonly<
  Record<string, { readonly command: string; readonly args: readonly string[] }>
> = {
  darwin: { command: "open", args: [] },
  linux: { command: "xdg-open", args: [] },
  win32: { command: "rundll32", args: ["url.dll,FileProtocolHandler"] },
};

// execFile, never a shell: the URL comes from MSAL but contains `&`, and a
// shell would treat it as a command separator.
export const openInSystemBrowser: BrowserOpener = async (url) => {
  const launcher = BROWSER_LAUNCHERS[process.platform];
  if (launcher === undefined) {
    throw new Error(
      `cannot open a browser on platform=${process.platform}; open the printed URL by hand`,
    );
  }
  const { execFile } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    execFile(launcher.command, [...launcher.args, url], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
};
/* v8 ignore stop -- @preserve */
