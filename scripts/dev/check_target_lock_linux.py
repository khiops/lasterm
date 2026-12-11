"""Linux directory locks and descendant supervision for the development check."""

from contextlib import ExitStack
import ctypes
import fcntl
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time


POLL_SECONDS = 0.05
DRAIN_SECONDS = 30
PR_SET_CHILD_SUBREAPER = 36
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def open_directory(path):
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError(f"Expected an absolute local directory path: {path}")
    fd = os.open(path.anchor, DIRECTORY)
    try:
        for component in path.parts[1:]:
            child = os.open(component, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def directory_id(fd):
    info = os.fstat(fd)
    mount = next((line.split()[1] for line in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines()
                  if line.startswith("mnt_id:")), None)
    if not info.st_ino or mount is None:
        raise ValueError("Directory or mount identity is unavailable")
    return info.st_dev, info.st_ino, mount


def verified_directory(path):
    fd = open_directory(path)
    try:
        return path, directory_id(fd)
    finally:
        os.close(fd)


def verify_storage(temp, root, root_id, targets):
    info = root.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError(f"The target lock root must be owned and writable only by this user: {root}")
    temp_mount = verified_directory(temp)[1][2]
    if root_id[2] != temp_mount or any(identity[2] != temp_mount for _, identity in targets):
        raise ValueError(f"The target root and targets must share the temporary directory's mount: {root}")
    filesystem = None
    for line in Path("/proc/self/mountinfo").read_text(errors="surrogateescape").splitlines():
        left, right = line.split(" - ", 1)
        fields = left.split()
        if fields[0] == temp_mount:
            if fields[3] != "/":
                raise ValueError(f"Use a temporary directory on the original filesystem mount: {temp}")
            filesystem = right.split()[0]
        mountpoint = re.sub(r"\\([0-7]{3})", lambda match: chr(int(match.group(1), 8)), fields[4])
        if Path(mountpoint).is_relative_to(root):
            raise ValueError(f"Mount inside target lock storage: {mountpoint}")
    if filesystem not in {"ext4", "xfs", "btrfs"}:
        raise ValueError(f"Target lock storage requires ext4, xfs or btrfs: {root} ({filesystem})")


def acquire(targets, locks, cancelled, timeout):
    deadline = time.monotonic() + timeout
    reported = set()
    while not cancelled() and time.monotonic() < deadline:
        with ExitStack() as attempt:
            acquired = []
            for identity, path in sorted({identity: path for path, identity in targets}.items()):
                fd = open_directory(path)
                attempt.callback(os.close, fd)
                if directory_id(fd) != identity:
                    raise ValueError(f"Target identity changed while waiting for the lock: {path}")
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    if path not in reported:
                        print(f"check target lock: waiting for target {path}", file=sys.stderr,
                              flush=True)
                        reported.add(path)
                    break
                acquired.append(fd)
            else:
                if cancelled() or time.monotonic() >= deadline:
                    break
                locks.enter_context(attempt.pop_all())
                return acquired
        time.sleep(min(POLL_SECONDS, max(0, deadline - time.monotonic())))
    if cancelled():
        return []
    raise TimeoutError("Timed out waiting for the listed targets")


def children_file():
    pid = os.getpid()
    children = Path(f"/proc/self/task/{pid}/children")
    if Path("/proc/self").readlink().name != str(pid):
        raise ValueError("The procfs PID view does not match the supervisor")
    children.read_text()
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    return children


def have_children(process):
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return False
        if not pid:
            return True
        if pid == process.pid:
            process.returncode = os.waitstatus_to_exitcode(status)


def stop_children(process, children):
    escalation = time.monotonic() + 2
    reported = set()
    while have_children(process):
        try:
            pids = children.read_text().split()
        except OSError as error:
            if "procfs" not in reported:
                print(f"check target lock: cannot read children; retaining targets: {error}",
                      file=sys.stderr, flush=True)
                reported.add("procfs")
            time.sleep(POLL_SECONDS)
            continue
        stop_signal = signal.SIGTERM if time.monotonic() < escalation else signal.SIGKILL
        # We alone reap these direct children. Their PIDs cannot be recycled
        # between enumeration and signaling. Detached descendants become ours
        # as soon as their original parents exit.
        for pid in pids:
            try:
                os.kill(int(pid), stop_signal)
            except ProcessLookupError:
                pass
            except OSError as error:
                if pid not in reported:
                    print(f"check target lock: cannot stop child {pid}; retaining targets: {error}",
                          file=sys.stderr, flush=True)
                    reported.add(pid)
        time.sleep(POLL_SECONDS)


def run(targets, command, env, cancelled, verify, timeout):
    children = children_file()
    with ExitStack() as locks:
        fds = acquire(targets, locks, cancelled, timeout)
        if not fds or cancelled():
            return 130
        verify()
        if cancelled():
            return 130
        process = subprocess.Popen(command, env=env, start_new_session=True, pass_fds=fds)
        deadline = None
        drain_expired = False
        try:
            while have_children(process):
                if cancelled():
                    break
                if process.returncode is not None:
                    deadline = deadline or (time.monotonic() + DRAIN_SECONDS)
                    if time.monotonic() >= deadline:
                        drain_expired = True
                        break
                time.sleep(POLL_SECONDS)
        finally:
            stop_children(process, children)
        if cancelled():
            print("check target lock: interrupted; no check descendants remain", file=sys.stderr,
                  flush=True)
            return 130
        if drain_expired:
            raise ValueError("A check descendant exceeded the drain deadline after the suite exited")
        result = process.returncode
        return result if result >= 0 else 128 - result
