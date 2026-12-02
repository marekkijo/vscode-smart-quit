# Smart Quit

Smart Quit remaps Cmd+Q on macOS so it closes the current VS Code window when other VS Code windows are still alive, and only quits the app when the current window appears to be the last active one.

Developer: Marek Kijo <marekkijo@gmail.com>

## How it works

Each VS Code window writes a heartbeat into the extension's shared storage. When you press Cmd+Q, the extension reads that registry:

- if more than one active window is present, it runs `workbench.action.closeWindow`
- if this window is the last active one, it runs `workbench.action.quit`

## Notes

- This is best-effort window tracking implemented in extension code because the VS Code API does not expose a built-in cross-window count.
- If VS Code crashes hard, stale entries are ignored automatically after the configured timeout.
- Use `Smart Quit: Show Status` from the Command Palette to open a detailed status report in the `Smart Quit` output channel.