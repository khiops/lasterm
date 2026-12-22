# lasterm: roadmap

What comes next, in order. The order says what is worked on first; it promises no date, and it
changes when a defect or a user's need says so. Each entry's issue holds its design and its state;
what has shipped is in [CHANGELOG.md](../CHANGELOG.md).

## Next

1. **Diagnose a problem from the app**
   - Detailed logging turned on from Settings, for the hub and its running agents, without what a
     terminal shows or receives ([#1339](https://github.com/khiops/lasterm/issues/1339)).
   - A second terminal on the Microsoft Store's PowerShell, which Windows can refuse with error 5
     ([#1325](https://github.com/khiops/lasterm/issues/1325)).
2. **Files between machines**
   - Download folders, and resume a download that stopped
     ([#840](https://github.com/khiops/lasterm/issues/840); single files already download).
   - Then copy or move files from one host to another
     ([#1229](https://github.com/khiops/lasterm/issues/1229)).
   - Pause a running upload, as folder downloads will allow
     ([#1342](https://github.com/khiops/lasterm/issues/1342)).
3. **Administrator terminals on Windows** without an external tool
   ([#1248](https://github.com/khiops/lasterm/issues/1248)).
4. **Drive a hub on another machine** from the desktop app
   ([#1230](https://github.com/khiops/lasterm/issues/1230)), in this order:
   - a hub that can safely listen beyond loopback ([#96](https://github.com/khiops/lasterm/issues/96));
   - TLS that carries the hub's identity ([#193](https://github.com/khiops/lasterm/issues/193));
   - a hub to install and update without the desktop ([#565](https://github.com/khiops/lasterm/issues/565));
   - the desktop connecting to it, and saying which hub it acts on
     ([#142](https://github.com/khiops/lasterm/issues/142)).

## Later

Open, not ordered. Each waits for the condition its issue names.

- Install a new version from inside the app ([#1216](https://github.com/khiops/lasterm/issues/1216)).
- Extensions over the hub's public API ([#81](https://github.com/khiops/lasterm/issues/81)).
- Fonts installed on the client's device ([#395](https://github.com/khiops/lasterm/issues/395)).
- Agents for FreeBSD ([#1306](https://github.com/khiops/lasterm/issues/1306)) and 32-bit ARM Linux
  ([#401](https://github.com/khiops/lasterm/issues/401)).

Defects are fixed as they are found, whatever their place here.
