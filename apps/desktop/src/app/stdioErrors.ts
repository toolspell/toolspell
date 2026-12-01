// Adapted from T3 Code (MIT): apps/desktop/src/app/stdioErrors.ts.

/**
 * Keeps console output from ever ending the app. T3 Code tolerates only EPIPE, ENOSPC and EDQUOT;
 * agents launch this app from terminals that close, which fail writes with EIO or EBADF too. Nothing
 * here may write to the console: a failure reported there would fail again, in a loop.
 */
export const ignoreStdioErrors = (streams: ReadonlyArray<NodeJS.EventEmitter>) => {
  for (const stream of streams) stream.on("error", () => {});
};
