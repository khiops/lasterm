"""Windows Job Objects for the development check target locks."""

import ctypes
from ctypes import wintypes
import os
import stat
import subprocess
import sys
import time


if os.name != "nt":
    sys.exit("check target lock: native Windows required")

kernel = ctypes.WinDLL("kernel32", use_last_error=True)
HANDLE = wintypes.HANDLE
DWORD = wintypes.DWORD


def api(name, result, *args):
    function = getattr(kernel, name)
    function.restype = result
    function.argtypes = args
    return function


close = api("CloseHandle", wintypes.BOOL, HANDLE)
create_job = api("CreateJobObjectW", HANDLE, ctypes.c_void_p, wintypes.LPCWSTR)
current_process = api("GetCurrentProcess", HANDLE)
assign = api("AssignProcessToJobObject", wintypes.BOOL, HANDLE, HANDLE)
terminate = api("TerminateJobObject", wintypes.BOOL, HANDLE, wintypes.UINT)
query = api("QueryInformationJobObject", wintypes.BOOL, HANDLE, ctypes.c_int,
            ctypes.c_void_p, DWORD, ctypes.c_void_p)
drive_type = api("GetDriveTypeW", wintypes.UINT, wintypes.LPCWSTR)
volume_info = api("GetVolumeInformationW", wintypes.BOOL, wintypes.LPCWSTR,
                  wintypes.LPWSTR, DWORD, ctypes.c_void_p, ctypes.c_void_p,
                  ctypes.c_void_p, wintypes.LPWSTR, DWORD)

ALREADY_EXISTS = 183
FIXED_DRIVE = 3
DRAIN_SECONDS = 30
POLL_SECONDS = 0.05


class JobAccounting(ctypes.Structure):
    _fields_ = [
        ("user", ctypes.c_int64), ("kernel", ctypes.c_int64),
        ("period_user", ctypes.c_int64), ("period_kernel", ctypes.c_int64),
        ("faults", DWORD), ("total", DWORD), ("active", DWORD), ("terminated", DWORD),
    ]


def active(job):
    accounting = JobAccounting()
    if not query(job, 1, ctypes.byref(accounting), ctypes.sizeof(accounting), None):
        raise ctypes.WinError(ctypes.get_last_error())
    return accounting.active


def verified_directory(path):
    if not path.is_absolute() or len(path.drive) != 2 or drive_type(path.anchor) != FIXED_DRIVE:
        raise ValueError(f"Not a path on a fixed local drive: {path}")
    filesystem = ctypes.create_unicode_buffer(32)
    if not volume_info(path.anchor, None, 0, None, None, None, filesystem, len(filesystem)):
        raise ctypes.WinError(ctypes.get_last_error())
    if filesystem.value != "NTFS":
        raise ValueError(f"Not on a verified NTFS volume: {path}")
    for ancestor in (*reversed(path.parents), path):
        info = ancestor.lstat()
        if (not stat.S_ISDIR(info.st_mode)
                or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError(f"Not an ordinary directory: {ancestor}")
    if not info.st_dev or not info.st_ino:
        raise ValueError(f"Directory identity is unavailable: {path}")
    return path.resolve(strict=True), (info.st_dev, info.st_ino)


def acquire(targets, cancelled, timeout):
    unique = {identity: path for path, identity in targets}
    deadline = time.monotonic() + timeout
    reported = set()
    while not cancelled() and time.monotonic() < deadline:
        jobs = []
        complete = False
        try:
            for identity, path in sorted(unique.items()):
                volume, file_id = identity
                ctypes.set_last_error(0)
                job = create_job(None, fr"Local\LastermCheckTarget.v1.{volume:x}.{file_id:x}")
                error = ctypes.get_last_error()
                if not job:
                    raise ctypes.WinError(error)
                if error == ALREADY_EXISTS:
                    close(job)
                    if path not in reported:
                        print(f"check target lock: waiting for target {path}", file=sys.stderr, flush=True)
                        reported.add(path)
                    break
                jobs.append(job)
            else:
                if cancelled() or time.monotonic() >= deadline:
                    break
                complete = True
                return jobs
        finally:
            if not complete:
                for job in reversed(jobs):
                    close(job)
        time.sleep(min(POLL_SECONDS, max(0, deadline - time.monotonic())))
    if cancelled():
        return []
    raise TimeoutError("Timed out waiting for the listed targets")


def worker(handles, command):
    # Associate before launching anything that can use the targets. Descendants
    # inherit membership, even when the Bash or Cargo process finishes first.
    for handle in handles:
        if not assign(handle, current_process()):
            raise ctypes.WinError(ctypes.get_last_error())
    return subprocess.run(command).returncode


def stop(job, process):
    if process.poll() is None:
        # Also cover interruption before the worker has joined the job.
        process.kill()
    if not terminate(job, 130):
        raise ctypes.WinError(ctypes.get_last_error())
    process.wait()
    while active(job):
        time.sleep(POLL_SECONDS)


def supervise(jobs, command, env, cancelled):
    for job in jobs:
        os.set_handle_inheritable(job, True)
    startup = subprocess.STARTUPINFO(lpAttributeList={"handle_list": jobs})
    process = subprocess.Popen(
        [sys.executable, "-B", __file__, "--worker", *(str(job) for job in jobs),
         "--", *command],
        startupinfo=startup, close_fds=True, env=env,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    deadline = None
    drain_expired = False
    try:
        while not cancelled():
            result = process.poll()
            if result is not None:
                if not active(jobs[0]):
                    return 130 if cancelled() else result
                if deadline is None:
                    deadline = time.monotonic() + DRAIN_SECONDS
                if time.monotonic() >= deadline:
                    drain_expired = True
                    break
            time.sleep(POLL_SECONDS)
    except BaseException:
        stop(jobs[0], process)
        raise
    stop(jobs[0], process)
    if drain_expired and not cancelled():
        raise ValueError("A check descendant exceeded the drain deadline after the suite exited")
    print("check target lock: interrupted; check job is empty", file=sys.stderr, flush=True)
    return 130


def run(targets, command, env, cancelled, verify, timeout):
    jobs = acquire(targets, cancelled, timeout)
    if not jobs:
        return 130
    try:
        verify()
        if cancelled():
            return 130
        return supervise(jobs, command, env, cancelled)
    finally:
        for job in reversed(jobs):
            close(job)


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        split = args.index("--")
        if args[0] != "--worker" or split < 2:
            raise ValueError("Expected Windows worker handles")
        sys.exit(worker(list(map(int, args[1:split])), args[split + 1:]))
    except (OSError, ValueError) as error:
        print(f"check target lock: {error}", file=sys.stderr)
        sys.exit(2)
