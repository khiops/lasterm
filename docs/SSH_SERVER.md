# Configuring an SSH server for Lasterm

What the hub needs from the sshd of a host it reaches, and what a hardened configuration can take
away. A default OpenSSH or Win32-OpenSSH configuration has all of it. How the hub deploys and starts
the agent is in [the architecture specification](SPEC.md#35-agent-binary-distribution).

## Remote agent platforms

| Remote OS | How the hub detects it | Agent availability |
| --- | --- | --- |
| Linux | `uname -sm` through the account's POSIX-compatible shell | GitHub Releases publish x64 and arm64 agents. |
| macOS | `uname -sm` through the account's POSIX-compatible shell | The hub detects x64 and arm64. GitHub Releases carry no macOS agent. |
| Windows | `PROCESSOR_ARCHITECTURE` through `cmd.exe`, or through an encoded PowerShell command when needed | GitHub Releases publish an x64 agent. The hub also detects arm64. |

The hub runs these probes over SSH exec channels and reads their marked replies separately from
shell startup output. On Windows, the scripts run in Windows PowerShell with profiles and interaction
disabled. The account's outer shell can still load its own profile before handing off the command.
The hub uses SFTP to transfer an agent where available, with an SSH exec fallback. After the agent
starts, its protocol carries terminal operations over the connection.
For a detected target with no release asset, provide a compatible agent in the hub's cache.

## The account

- **One authentication method.** A public key, from a file or the SSH agent, or a password. The hub
  never answers keyboard-interactive and does not chain methods: a server with
  `PasswordAuthentication no` that asks for passwords through keyboard-interactive (PAM), or with
  `AuthenticationMethods publickey,password`, refuses it. On Windows, the default `sshd_config` reads
  the keys of an account in Administrators from `C:\ProgramData\ssh\administrators_authorized_keys`,
  not from the account's own `.ssh\authorized_keys`.
- **Admission.** `AllowUsers`, `AllowGroups`, `DenyUsers` and `DenyGroups` must let the account in.
- **Commands.** The hub detects the system, deploys and starts the agent with commands on exec
  channels. The account needs a shell that runs them (not `nologin`), and no `ForceCommand`: an
  account restricted to `internal-sftp` cannot run the agent.
- **Command replies.** The hub accepts up to 16 MiB of combined stdout and stderr for a one-shot
  SSH command. If the limit is exceeded, the hub rejects the reply and requests channel closure.
  The remote command may already have run. Terminal output and file contents stream separately.
- **Sessions.** The hub keeps one connection per host and holds up to three session channels on it
  at once: the agent's, a command beside it, and, where SFTP is refused, the refused SFTP request,
  which stays open. `MaxSessions` must be 3 or more; the default is 10. Each download of the host's
  logs takes one more while it runs, and so does, where SFTP is refused, each file downloaded and
  each folder listed for a download.
- **Algorithms.** The hub speaks what its SSH library (ssh2 1.17) does: `curve25519-sha256`, ECDH
  over the NIST curves or Diffie-Hellman for the key exchange, and ed25519, ECDSA or RSA
  (`rsa-sha2-256`, `rsa-sha2-512`) host keys. A server limited to the post-quantum exchanges
  (`mlkem768x25519-sha256`, `sntrup761x25519-sha512@openssh.com`) refuses it: keep `curve25519-sha256`
  in `KexAlgorithms`.
- **A jump host** (ProxyJump) forwards the hub's TCP connection to the target: it needs
  `AllowTcpForwarding` set to `yes` or `local`, and not `DisableForwarding yes`.

## SFTP

The hub uploads the agent over SFTP where the server offers it (`Subsystem sftp …`, on by default),
and over an exec channel otherwise (#722), with the same checks before anything runs it. Nothing
requires SFTP; a host without it shows a note in its status.

## SSH Ports

Open **SSH Ports…** from a saved SSH host's menu to reach a service from this
computer over the existing SSH connection. Add a rule with the destination as
seen from the remote host. The remote address defaults to `127.0.0.1` and the
local port defaults to the entered remote port. Check the box beside a rule to
enable it. When a connection to the authorized route is ready, the hub attempts
to open the port. Copy the local address from a listening rule and use it in
the local client.

The hub listens at IPv4 `127.0.0.1` only. Processes on the computer running the
hub can reach the listener. The SSH server can limit TCP forwarding with
`AllowTcpForwarding` or `PermitOpen`. **Listening** describes the local port.
**Test connection** makes one TCP attempt to the saved destination and displays
its result and time. A successful result confirms the TCP connection opened.

A temporary SSH outage ends the forwarded TCP streams. Lasterm reopens enabled
ports on the same local addresses when it reconnects on the same SSH route.
Clients can then make fresh TCP connections. A change to the SSH address,
account, or effective bastion stops forwarding. If any ports were listening,
Lasterm shows one notice for that host. **SSH Ports…** shows **Reconnect
required** until an explicit new connection to the changed route succeeds.
Choose **Connect** if the host is disconnected, or **Reconnect** if it already
has a connection, using the host's controls. The terminal's **Reconnect** banner
resumes the terminal and preserves the saved forwarding authority. Correct an
unusable bastion first. A connection refused to
preserve held daemon terminals leaves the ports suspended. Restoring the prior
SSH route can recover those terminals.

Unchecking the box, removing the rule, or disconnecting the host closes the
associated streams. Enabled rules keep their local port reserved against other
Lasterm rules while disconnected. If another application occupies the port,
free the port and toggle the rule off and on, or edit the local port.

## Keeping the agent running (#79)

A POSIX host that keeps its agent running as a daemon is reached through a `direct-streamlocal`
channel to the daemon's Unix socket where the SSH server allows it: `AllowStreamLocalForwarding`
set to `yes` (the default) or `local`, not `DisableForwarding yes`, and no `restrict` or
`no-port-forwarding` on the account's key in `authorized_keys`.

Where it does not, the hub reaches the daemon through a relay instead (#755): it runs
`lasterm-agent --attach` in an exec channel, which connects to the socket as the account and copies
bytes both ways. No forwarding is needed, nothing listens on the network, and the terminals still
outlive the connection. The relay is one more process on the host for as long as the hub is
connected. The host's status says so: "Socket forwarding refused: agent reached through a relay" in
its tooltip, and a note in its dialog. The hub remembers this for the host until it restarts, until
the host's address, account, port, key, jump or daemon setting changes, or until someone uses Connect
or Reconnect in the host's menu; until then its connections go through the relay from the start.
Allowing the forwarding is not needed; after allowing it anyway, Reconnect goes back to the channel.

OpenSSH refuses the channel with the same answer it gives for a socket nobody listens on, so the hub
asks the host which it is: whether `/proc/net/unix` lists the socket as listening. A host without
that file or without `awk` cannot say. There the hub asks the relay before starting anything: a
daemon it reaches is used, and one it does not find is started, then reached through the channel, or
through the relay once more if the channel never answers. A daemon that was already listening before
the hub tried is used as it is, never stopped.

A Windows host's daemon listens on a named pipe, which no SSH channel carries: the hub always
reaches it through the relay, whatever `AllowStreamLocalForwarding` says (#755). The daemon must
outlive the SSH session, whose processes Win32-OpenSSH puts in a job that kills them at its end:
the agent starts it broken away from that job, which Win32-OpenSSH allows. Where the job does not,
the host runs its agent on stdio, its terminals end with the connection, and its dialog and tooltip
say why.

## Windows: the default shell

Win32-OpenSSH runs every command through the `DefaultShell` set under `HKLM\SOFTWARE\OpenSSH`:
cmd.exe unless it names another. cmd.exe and PowerShell both work.

Under PowerShell, the account's profile runs before **every** command the hub sends, the agent's
included, because sshd passes no `-NoProfile` (#749). Keep it silent on stdout and fast. The hub reads
each answer after a marker and finds the agent's first frame behind up to 64 KiB of output, and it
measures the profile's time on each connection's first command, up to 30 s. But SFTP gets no such
care: by Win32-OpenSSH's source, sshd starts its SFTP server through the same shell, so a profile
that prints would break it, as a chatty `.bashrc` does on Linux, and the agent then travels over the
exec channel. A profile also must not
read stdin, exit, or redefine `echo` or `powershell`. [`SPEC.md` §3.5](SPEC.md), "What a PowerShell
profile may do", has the details. cmd.exe's AutoRun (`HKCU\Software\Microsoft\Command Processor`) runs
the same way under cmd.exe; a `chcp 65001` there prints "Active code page: 65001" before every
command, which the hub copes with too. The
[PowerShell directory snippet](CONFIG_REFERENCE.md#following-powershells-directory)
wraps `prompt` without printing anything when loaded. Hub commands do not call the prompt.

**Skipping the profile.** For Windows PowerShell (`powershell.exe`), set `DefaultShellCommandOption`
to `-NoProfile`:

```powershell
New-ItemProperty -Path HKLM:\SOFTWARE\OpenSSH -Name DefaultShellCommandOption -Value '-NoProfile' -PropertyType String -Force
```

sshd then runs `powershell.exe -NoProfile "<command>"` in place of `powershell.exe -c "<command>"`,
and Windows PowerShell takes an argument that is no switch for the command. This applies to every
command any client runs through that sshd; an interactive shell without a command is not affected.
How far this is verified: Win32-OpenSSH's source (`do_exec_windows`, branch `latestw_all`) passes the
value as one argument in place of `-c`, and the hub's whole deployment and an agent exchange pass
through that command line in the local test harness (`agent-deployer.spec.ts`). It has not been tried
against a running sshd.

What does not work:
- `-NoProfile -Command`: sshd passes the value as one argument, quoted because it holds a space, and
  PowerShell looks for a command named `-NoProfile`.
- `-NoProfile` with PowerShell 7 (`pwsh.exe`), which takes a bare argument for a script file. The same
  source shows that with `DefaultShellEscapeArguments` set to 0, sshd inserts the option as it is for
  a shell it does not recognise as Windows PowerShell, so `-NoProfile -Command` could work there.
  That is unverified.

## Windows Server 2022: background colours after a resize (#1187)

On Windows Server 2022 (build 20348), the host's console pads each line it reflows on a resize
with the attributes of the line's last visible character (microsoft/terminal#32, fixed in
microsoft/terminal#12637, which Server 2022 predates). A line ending in text on a coloured
background then shows that colour to the end of the line after the terminal is resized, for
example by opening or closing the files panel. Lasterm only passes the new size on; `ssh` from
Windows Terminal to the same host shows the same thing, and a Windows 11 build 26100 host does not.

PowerShell 7 triggers it with its default directory colour, `$PSStyle.FileInfo.Directory`, which is a
blue background, since `ls` puts the name last on its line. A foreground-only colour in the
account's PowerShell profile on the host avoids it:

```powershell
$PSStyle.FileInfo.Directory = "`e[34;1m"
```
